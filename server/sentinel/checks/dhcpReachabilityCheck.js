import { fetchXcc } from '../../validationEngine/xccClient.js';
// Shared, injection-safe probe: hosts come from Gateway config (free text). The
// old local ping ran `exec(\`ping ${host}\`)` through a shell on an unvalidated
// relay-server string.
import {
  isSafeHost,
  pingHost,
  icmpAvailable,
  probeVantage,
  unreachableVerdict,
} from './netProbe.js';
import { resolveSiteScope, scopeServices, describeScope } from './siteScope.js';

/**
 * ICMP reachability with an honest verdict:
 *   reachable true  -> answered ping
 *   reachable false -> verifiably did not answer (critical)
 *   reachable null  -> not verifiable from AURA (info): no ICMP on this host, or
 *                      a private address seen from a cloud-hosted AURA
 */
async function icmpVerdict(host, vantage) {
  if (!isSafeHost(host)) {
    return { reachable: false, severity: 'warning', detail: 'Configured value is not a valid address' };
  }
  if (!(await icmpAvailable())) {
    return {
      reachable: null,
      severity: 'info',
      detail: 'AURA host cannot send ICMP, so this was not verified',
    };
  }
  if (await pingHost(host)) return { reachable: true, severity: null, detail: 'Answered ping' };
  const v = unreachableVerdict(host, vantage);
  return {
    reachable: v.verifiable ? false : null,
    severity: v.severity,
    detail: v.reason ?? 'No reply to ping',
  };
}

function toArray(val) {
  return Array.isArray(val?.data) ? val.data : Array.isArray(val) ? val : [];
}

function isValidIp(ip) {
  return typeof ip === 'string' && /^\d{1,3}(\.\d{1,3}){3}$/.test(ip) && ip !== '0.0.0.0';
}

export async function runDhcpReachabilityCheck(opts) {
  const [topologies, services, scope] = await Promise.all([
    fetchXcc('/v1/topologies', opts),
    fetchXcc('/v1/services', opts).catch(() => []),
    resolveSiteScope(opts),
  ]);
  scopeServices(services, scope);
  const vantage = probeVantage();
  // Site selected: only the VLANs its WLANs and profiles actually use.
  const topoArr = scope
    ? toArray(topologies).filter((t) => scope.topologyIds.has(String(t.id)))
    : toArray(topologies);

  const alerts = [];

  // ── Local DHCP Server topologies ──
  const localServerTopos = topoArr.filter(
    (t) => t.dhcpMode === 'DHCPServer' || t.dhcpMode === 'Local'
  );

  const localResults = await Promise.all(
    localServerTopos.map(async (t) => {
      const label = t.name ?? `VLAN ${t.vlanid}`;
      const hasPool = isValidIp(t.dhcpStartIpRange) && isValidIp(t.dhcpEndIpRange);
      const gateway = t.gateway;
      const hasGateway = isValidIp(gateway);

      let gatewayReachable = null;
      let gatewayCheck = null;
      if (hasGateway) {
        gatewayCheck = await icmpVerdict(gateway, vantage);
        gatewayReachable = gatewayCheck.reachable;
      }

      const issues = [];
      if (!hasPool) issues.push('no IP pool configured');
      if (hasGateway && gatewayReachable === false) issues.push('gateway unreachable');

      return {
        label,
        vlanId: t.vlanid,
        pool: hasPool ? `${t.dhcpStartIpRange} – ${t.dhcpEndIpRange}` : null,
        gateway: gateway ?? null,
        gatewayReachable,
        gatewayCheck,
        hasPool,
        issues,
      };
    })
  );

  for (const r of localResults) {
    if (!r.hasPool) {
      alerts.push({
        id: `dhcp_reachability:local:${r.vlanId}:no_pool`,
        severity: 'warning',
        checkName: 'dhcp_reachability',
        message: `${r.label} (VLAN ${r.vlanId}) has DHCPServer mode but no IP pool configured`,
        target: r.label,
        context: { vlanId: r.vlanId, mode: 'local' },
      });
    }
    if (r.gatewayCheck?.severity) {
      alerts.push({
        id: `dhcp_reachability:local:${r.vlanId}:gw_down`,
        severity: r.gatewayCheck.severity,
        checkName: 'dhcp_reachability',
        message: `${r.label} (VLAN ${r.vlanId}) gateway ${r.gateway} ${
          r.gatewayReachable === false ? 'is unreachable' : 'was not verified'
        } — ${r.gatewayCheck.detail}`,
        target: r.gateway,
        context: { vlanId: r.vlanId, gateway: r.gateway, mode: 'local' },
      });
    }
  }

  // ── DHCPRelay topologies ──
  const relayServers = new Map(); // ip -> { host, vlanNames[] }
  for (const t of topoArr) {
    if (t.dhcpMode !== 'DHCPRelay' && t.dhcpMode !== 'DHCP Relay') continue;
    const vlanLabel = t.name ?? `VLAN ${t.vlanid}`;
    const raw = t.dhcpRelayServers ?? t.dhcpServers;
    let hosts = [];
    if (typeof raw === 'string' && raw.trim()) {
      hosts = raw.split(/[,;\s]+/).map((s) => s.trim()).filter(Boolean);
    } else if (Array.isArray(raw)) {
      hosts = raw.map((r) => (typeof r === 'string' ? r : r.ip ?? r.host ?? r.address)).filter(Boolean);
    }
    if (!hosts.length && isValidIp(t.foreignIpAddress)) {
      hosts.push(t.foreignIpAddress);
    }
    for (const host of hosts) {
      if (relayServers.has(host)) {
        relayServers.get(host).vlanNames.push(vlanLabel);
      } else {
        relayServers.set(host, { host, vlanNames: [vlanLabel] });
      }
    }
  }

  const relayResults = await Promise.all(
    [...relayServers.entries()].map(async ([ip, { host, vlanNames }]) => {
      const check = await icmpVerdict(host, vantage);
      if (check.severity) {
        alerts.push({
          id: `dhcp_reachability:relay:${ip}`,
          severity: check.severity,
          checkName: 'dhcp_reachability',
          message: `DHCP relay server ${host} ${
            check.reachable === false ? 'unreachable' : 'not verified'
          } (used by ${vlanNames.join(', ')}) — ${check.detail}`,
          target: ip,
          context: { host, vlanNames, mode: 'relay', probedFrom: vantage },
        });
      }
      return { server: host, usedBy: vlanNames.join(', '), reachable: check.reachable, detail: check.detail };
    })
  );

  // ── Evidence ──
  const localOk = localResults.filter((r) => r.issues.length === 0).length;
  const relayOk = relayResults.filter((r) => r.reachable === true).length;

  let summary = '';
  if (localServerTopos.length === 0 && relayServers.size === 0) {
    summary = `${topoArr.length} network(s) scanned. No DHCP server or relay configuration found.`;
  } else {
    const parts = [];
    if (localServerTopos.length > 0) {
      parts.push(`${localOk}/${localServerTopos.length} local DHCP server network(s) OK`);
    }
    if (relayServers.size > 0) {
      parts.push(`${relayOk}/${relayServers.size} relay server(s) reachable`);
    }
    summary = parts.join('; ') + '.';
  }

  const evidence = {
    scope: describeScope(scope),
    probedFrom: vantage === 'cloud' ? 'AURA (cloud-hosted)' : 'AURA (on the LAN)',
    method: 'Config check (pool present) + ICMP ping of VLAN gateway and relay servers',
    networks: topoArr.map((t) => ({
      name: t.name ?? `VLAN ${t.vlanid}`,
      vlanId: t.vlanid,
      dhcpMode:
        t.dhcpMode === 'DHCPRelay' || t.dhcpMode === 'DHCP Relay' ? 'Relay'
        : t.dhcpMode === 'DHCPServer' || t.dhcpMode === 'Local' ? 'Server'
        : t.dhcpMode ?? 'None',
    })),
    localServers: localResults,
    reachabilityResults: relayResults.sort((a, b) => Number(a.reachable) - Number(b.reachable)),
    summary,
  };

  return { alerts, evidence };
}
