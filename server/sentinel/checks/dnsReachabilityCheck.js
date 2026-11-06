/**
 * DNS reachability check.
 *
 * Topologies whose local DHCP server hands out DNS servers (dhcpDnsServers on
 * /v1/topologies) are promising clients a resolver. This check verifies each
 * configured resolver actually answers (TCP 53, ICMP fallback). A network with
 * no local DHCP DNS configuration has nothing to verify and reports clean.
 */

import { fetchXcc } from '../../validationEngine/xccClient.js';
import { isLoopback, dnsProbe, probeVantage, unreachableVerdict } from './netProbe.js';
import { resolveSiteScope, scopeServices, describeScope } from './siteScope.js';

function toArray(val) {
  return Array.isArray(val?.data) ? val.data : Array.isArray(val) ? val : [];
}

function isLocalDhcpMode(mode) {
  return mode === 'DHCPServer' || mode === 'Local';
}

/** Parse the controller's comma/space separated server list field. */
export function parseDnsServers(raw) {
  if (!raw || typeof raw !== 'string') return [];
  return raw
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter((s) => s && s !== '0.0.0.0');
}

export async function runDnsReachabilityCheck(opts) {
  const [allTopologies, services, scope] = await Promise.all([
    fetchXcc('/v1/topologies', opts).then(toArray),
    fetchXcc('/v1/services', opts).catch(() => []),
    resolveSiteScope(opts),
  ]);
  scopeServices(services, scope);
  // Site selected: only the VLANs its WLANs and profiles actually use.
  const topologies = scope
    ? allTopologies.filter((t) => scope.topologyIds.has(String(t.id)))
    : allTopologies;
  const vantage = probeVantage();

  // server -> networks that advertise it
  const servers = new Map();
  let scopesWithDns = 0;
  for (const topo of topologies) {
    if (!isLocalDhcpMode(topo.dhcpMode)) continue;
    const list = parseDnsServers(topo.dhcpDnsServers);
    if (list.length > 0) scopesWithDns += 1;
    for (const host of list) {
      if (isLoopback(host)) continue;
      if (!servers.has(host)) servers.set(host, []);
      servers.get(host).push(topo.name ?? `VLAN ${topo.vlanid}`);
    }
  }

  const alerts = [];
  const results = [];

  await Promise.all(
    [...servers.entries()].map(async ([host, networks]) => {
      // A real DNS query over UDP 53: any answer, even REFUSED, means a
      // resolver is listening.
      const { outcome } = await dnsProbe(host);
      let result = 'reachable';
      let severity = null;
      let detail = 'Answered a DNS query';
      if (outcome === 'refused') {
        result = 'not listening';
        severity = 'critical';
        detail = 'Host answered that nothing is listening on UDP 53';
      } else if (outcome !== 'reply') {
        const verdict = unreachableVerdict(host, vantage);
        result = verdict.verifiable ? 'no answer' : 'unverified';
        severity = verdict.severity;
        detail = verdict.reason ?? 'No answer to a DNS query within 3 s';
      }
      results.push({ server: host, usedBy: networks.join(', '), result, detail });
      if (severity) {
        alerts.push({
          id: `dns_reachability:${host}`,
          severity,
          checkName: 'dns_reachability',
          message: `DNS server ${host} ${result} — advertised to clients on ${networks.join(', ')}. ${detail}`,
          target: host,
          context: { host, networks, result, probedFrom: vantage },
        });
      }
    })
  );

  const reachableCount = results.filter((r) => r.result === 'reachable').length;
  const evidence = {
    scope: describeScope(scope),
    probedFrom: vantage === 'cloud' ? 'AURA (cloud-hosted)' : 'AURA (on the LAN)',
    method: 'DNS query for the root NS set over UDP 53',
    reachabilityResults: results.sort(
      (a, b) => Number(a.result === 'reachable') - Number(b.result === 'reachable')
    ),
    summary:
      servers.size === 0
        ? `${topologies.length} network(s) scanned — no local DHCP scopes advertise DNS servers, nothing to verify.`
        : `${reachableCount}/${servers.size} DNS server(s) reachable across ${scopesWithDns} DHCP scope(s).`,
  };

  return { alerts, evidence };
}
