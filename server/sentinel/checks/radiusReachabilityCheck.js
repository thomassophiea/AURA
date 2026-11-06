import { fetchXcc } from '../../validationEngine/xccClient.js';
// Shared, injection-safe probes: hosts come from controller config (free
// text), so they are validated and never passed through a shell.
import {
  isLoopback,
  radiusProbe,
  pingHost,
  icmpAvailable,
  probeVantage,
  unreachableVerdict,
} from './netProbe.js';
import { resolveSiteScope, scopeServices, describeScope } from './siteScope.js';

const DEFAULT_RADIUS_PORT = 1812;

/**
 * Extract unique RADIUS server host:port pairs from AAA policies.
 * XCC API uses `authenticationRadiusServers` (array of RadiusServerElement)
 * with `ipAddress` for the host and `authPort` (default 1812) for the port.
 * Also checks `accountingRadiusServers` for accounting-only servers.
 */
/** The shared secret when the Gateway returned a real one (not a mask). */
function usableSecret(server) {
  const v = server?.sharedSecret ?? server?.secret;
  return typeof v === 'string' && v && !/^\*+$/.test(v) ? v : '';
}

function extractRadiusServers(policies) {
  const servers = new Map(); // "host:port" -> { host, port, policyNames[], type }
  const arr = Array.isArray(policies?.data) ? policies.data : Array.isArray(policies) ? policies : [];

  for (const policy of arr) {
    const policyName = policy.name ?? policy.id ?? 'unknown';

    // Auth servers — XCC field: authenticationRadiusServers
    const authServers = policy.authenticationRadiusServers ?? policy.radiusAuthServers ?? policy.radiusServers ?? [];
    for (const server of authServers) {
      const host = server.ipAddress ?? server.host ?? server.ip;
      if (!host || isLoopback(host)) continue;
      const port = server.authPort ?? server.port ?? DEFAULT_RADIUS_PORT;
      const key = `${host}:${port}`;
      if (servers.has(key)) {
        servers.get(key).policyNames.push(policyName);
      } else {
        servers.set(key, {
          host,
          port,
          policyNames: [policyName],
          type: 'Authentication',
          secret: usableSecret(server),
        });
      }
    }

    // Accounting servers — XCC field: accountingRadiusServers
    const acctServers = policy.accountingRadiusServers ?? policy.radiusAcctServers ?? [];
    for (const server of acctServers) {
      const host = server.ipAddress ?? server.host ?? server.ip;
      if (!host || isLoopback(host)) continue;
      const port = server.port ?? 1813;
      const key = `${host}:${port}`;
      if (servers.has(key)) {
        if (!servers.get(key).policyNames.includes(policyName)) {
          servers.get(key).policyNames.push(policyName);
        }
        servers.get(key).type = 'Auth + Accounting';
      } else {
        servers.set(key, {
          host,
          port,
          policyNames: [policyName],
          type: 'Accounting',
          secret: usableSecret(server),
        });
      }
    }
  }
  return servers;
}

/**
 * Run RADIUS reachability checks. Returns array of alert descriptors.
 */
/**
 * Classify one RADIUS server from a Status-Server exchange.
 *   reply   -> reachable (verified)
 *   refused -> critical: ICMP port-unreachable, nothing listens on that port
 *   silent  -> unverified unless the host itself is provably down. RADIUS
 *              servers silently drop requests from clients they do not know,
 *              and AURA is normally not a registered RADIUS client.
 */
async function classifyRadiusServer({ host, port, secret }, vantage) {
  const probe = await radiusProbe(host, port, secret);
  if (probe.outcome === 'reply') {
    return { status: 'reachable', severity: null, detail: 'Answered a RADIUS Status-Server' };
  }
  if (probe.outcome === 'refused') {
    return {
      status: 'not listening',
      severity: 'critical',
      detail: `Host answered that nothing is listening on UDP ${port}`,
    };
  }
  if (probe.outcome === 'invalid-host') {
    return { status: 'invalid host', severity: 'warning', detail: 'Configured host is not a valid address' };
  }
  const verdict = unreachableVerdict(host, vantage);
  if (!verdict.verifiable) return { status: 'unverified', severity: 'info', detail: verdict.reason };
  if ((await icmpAvailable()) && !(await pingHost(host))) {
    return {
      status: 'host down',
      severity: 'critical',
      detail: 'No RADIUS reply and the host does not answer ping',
    };
  }
  return {
    status: 'unverified',
    severity: 'info',
    detail:
      'No RADIUS reply to AURA. Servers ignore clients they do not know, so silence is not proof of an outage',
  };
}

/**
 * Run RADIUS reachability checks. Returns array of alert descriptors.
 */
export async function runRadiusReachabilityCheck(opts) {
  const [policies, services, scope] = await Promise.all([
    fetchXcc('/v1/aaapolicy', opts),
    fetchXcc('/v1/services', opts),
    resolveSiteScope(opts),
  ]);
  const vantage = probeVantage();
  const allPolicies = Array.isArray(policies?.data) ? policies.data : Array.isArray(policies) ? policies : [];
  const svcArr = scopeServices(services, scope);
  // Site selected: only the AAA policies its WLANs (and the site itself) use.
  const policyArr = scope
    ? allPolicies.filter((p) => scope.aaaPolicyIds.has(String(p.id)))
    : allPolicies;

  // Map policy ID/name -> WLANs that reference it
  const wlansByPolicy = new Map();
  for (const svc of svcArr) {
    const svcName = svc.serviceName ?? svc.name ?? svc.ssid;
    const policyRef = svc.aaaPolicyId ?? svc.aaaPolicy ?? svc.aaaProfileId;
    if (policyRef) {
      const key = String(policyRef);
      if (!wlansByPolicy.has(key)) wlansByPolicy.set(key, []);
      wlansByPolicy.get(key).push(svcName);
    }
  }

  const servers = extractRadiusServers(policyArr);
  const alerts = [];
  const probeResults = [];

  await Promise.all(
    [...servers.entries()].map(async ([key, server]) => {
      const { host, port, policyNames, type } = server;
      const result = await classifyRadiusServer(server, vantage);
      probeResults.push({ host, port, policyNames, role: type, ...result });
      if (result.severity) {
        alerts.push({
          id: `radius_reachability:${key}`,
          severity: result.severity,
          checkName: 'radius_reachability',
          message: `RADIUS server ${host}:${port} ${result.status} (${type}, policy: ${policyNames.join(', ')}) — ${result.detail}`,
          target: host,
          context: { host, port, policyNames, type, status: result.status, probedFrom: vantage },
        });
      }
    }),
  );

  const reachableCount = probeResults.filter((r) => r.status === 'reachable').length;
  const unverifiedCount = probeResults.filter((r) => r.status === 'unverified').length;
  const skippedCount = policyArr.reduce((n, p) => {
    const auth = (p.authenticationRadiusServers ?? []).filter((s) => isLoopback(s.ipAddress ?? s.host ?? ''));
    const acct = (p.accountingRadiusServers ?? []).filter((s) => isLoopback(s.ipAddress ?? s.host ?? ''));
    return n + auth.length + acct.length;
  }, 0);

  const evidence = {
    scope: describeScope(scope),
    probedFrom: vantage === 'cloud' ? 'AURA (cloud-hosted)' : 'AURA (on the LAN)',
    method: 'RADIUS Status-Server over UDP (RFC 5997); ping only to tell a silent server from a dead host',
    serversFound: servers.size,
    skippedLoopback: skippedCount,
    policies: policyArr.map((p) => {
      const pName = p.name ?? p.id;
      const wlans = wlansByPolicy.get(String(p.id)) ?? wlansByPolicy.get(pName) ?? [];
      return {
        name: pName,
        authServers: (p.authenticationRadiusServers ?? []).length,
        acctServers: (p.accountingRadiusServers ?? []).length,
        usedByWlans: wlans.length > 0 ? wlans.join(', ') : 'Not assigned',
      };
    }),
    reachabilityResults: probeResults
      .sort((a, b) => Number(a.status === 'reachable') - Number(b.status === 'reachable'))
      .map((r) => ({
        server: r.host,
        port: r.port,
        role: r.role,
        policy: r.policyNames.join(', '),
        result: r.status,
        detail: r.detail,
      })),
    summary: servers.size === 0
      ? `${policyArr.length} AAA policy(s) in scope (${describeScope(scope)}).${skippedCount ? ` ${skippedCount} loopback server(s) excluded.` : ''} No external RADIUS servers to verify.`
      : `${reachableCount}/${servers.size} RADIUS server(s) answered; ${unverifiedCount} unverified from AURA (${describeScope(scope)}).${skippedCount ? ` ${skippedCount} loopback excluded.` : ''}`,
  };

  return { alerts, evidence };
}
