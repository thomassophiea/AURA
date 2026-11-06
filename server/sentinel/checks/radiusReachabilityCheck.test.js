import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../validationEngine/xccClient.js', () => ({
  fetchXcc: vi.fn(),
}));

// Probes are mocked: the check's job is to turn probe outcomes into verdicts.
vi.mock('./netProbe.js', async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    radiusProbe: vi.fn(),
    pingHost: vi.fn(),
    icmpAvailable: vi.fn(async () => true),
    probeVantage: vi.fn(() => 'lan'),
  };
});

import { fetchXcc } from '../../validationEngine/xccClient.js';
import { radiusProbe, pingHost, probeVantage, icmpAvailable } from './netProbe.js';
import { runRadiusReachabilityCheck } from './radiusReachabilityCheck.js';

const OPTS = { authToken: 'x', controllerUrl: 'http://test' };

function gateway({ policies = [], services = [], site = null, profiles = {} } = {}) {
  fetchXcc.mockImplementation(async (path) => {
    if (path === '/v1/aaapolicy') return { data: policies };
    if (path === '/v1/services') return services;
    if (path.startsWith('/v3/sites/')) return site;
    if (path.startsWith('/v3/profiles/')) return profiles[decodeURIComponent(path.split('/').pop())];
    return [];
  });
}

beforeEach(() => {
  fetchXcc.mockReset();
  radiusProbe.mockReset();
  pingHost.mockReset();
  probeVantage.mockReturnValue('lan');
  icmpAvailable.mockResolvedValue(true);
});

describe('radiusReachabilityCheck', () => {
  it('returns no alerts when no AAA policies exist', async () => {
    gateway();
    const { alerts } = await runRadiusReachabilityCheck(OPTS);
    expect(alerts).toEqual([]);
  });

  it('returns no alerts when policies have no radius servers', async () => {
    gateway({ policies: [{ name: 'policy1' }] });
    const { alerts } = await runRadiusReachabilityCheck(OPTS);
    expect(alerts).toEqual([]);
  });

  it('is clean when the server answers Status-Server', async () => {
    gateway({ policies: [{ name: 'Corp', authenticationRadiusServers: [{ ipAddress: '10.0.0.5' }] }] });
    radiusProbe.mockResolvedValue({ outcome: 'reply' });
    const { alerts, evidence } = await runRadiusReachabilityCheck(OPTS);
    expect(alerts).toEqual([]);
    expect(evidence.reachabilityResults[0].result).toBe('reachable');
  });

  it('is critical when the host says nothing listens on the RADIUS port', async () => {
    gateway({
      policies: [{ name: 'Corp-AAA', radiusServers: [{ host: '192.168.255.254', port: 1812 }] }],
    });
    radiusProbe.mockResolvedValue({ outcome: 'refused' });
    const { alerts } = await runRadiusReachabilityCheck(OPTS);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].severity).toBe('critical');
    expect(alerts[0].checkName).toBe('radius_reachability');
    expect(alerts[0].target).toBe('192.168.255.254');
    expect(alerts[0].context.port).toBe(1812);
    expect(alerts[0].id).toBe('radius_reachability:192.168.255.254:1812');
    expect(alerts[0].context.policyNames).toContain('Corp-AAA');
  });

  it('treats silence from a live host as unverified (info), not an outage', async () => {
    gateway({ policies: [{ name: 'P', authenticationRadiusServers: [{ ipAddress: '8.8.8.8' }] }] });
    radiusProbe.mockResolvedValue({ outcome: 'silent' });
    pingHost.mockResolvedValue(true);
    const { alerts } = await runRadiusReachabilityCheck(OPTS);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].severity).toBe('info');
    expect(alerts[0].context.status).toBe('unverified');
  });

  it('is critical when the server is silent and the host is down', async () => {
    gateway({ policies: [{ name: 'P', authenticationRadiusServers: [{ ipAddress: '203.0.113.9' }] }] });
    radiusProbe.mockResolvedValue({ outcome: 'silent' });
    pingHost.mockResolvedValue(false);
    const { alerts } = await runRadiusReachabilityCheck(OPTS);
    expect(alerts[0].severity).toBe('critical');
    expect(alerts[0].context.status).toBe('host down');
  });

  it('does not call a private server down when AURA is cloud-hosted', async () => {
    probeVantage.mockReturnValue('cloud');
    gateway({ policies: [{ name: 'Pf', authenticationRadiusServers: [{ ipAddress: '192.168.100.1' }] }] });
    radiusProbe.mockResolvedValue({ outcome: 'silent' });
    const { alerts, evidence } = await runRadiusReachabilityCheck(OPTS);
    expect(alerts[0].severity).toBe('info');
    expect(alerts[0].message).toContain('private address');
    expect(pingHost).not.toHaveBeenCalled();
    expect(evidence.probedFrom).toContain('cloud');
  });

  it('deduplicates servers used by multiple policies', async () => {
    gateway({
      policies: [
        { name: 'Policy-A', radiusServers: [{ host: '10.0.0.1', port: 1812 }] },
        { name: 'Policy-B', radiusServers: [{ host: '10.0.0.1', port: 1812 }] },
      ],
    });
    radiusProbe.mockResolvedValue({ outcome: 'refused' });
    const { alerts } = await runRadiusReachabilityCheck(OPTS);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].context.policyNames).toEqual(['Policy-A', 'Policy-B']);
  });

  it('checks only the policies the selected site deploys', async () => {
    gateway({
      policies: [
        { id: 'p-site', name: 'SitePolicy', authenticationRadiusServers: [{ ipAddress: '10.1.1.1' }] },
        { id: 'p-other', name: 'OtherPolicy', authenticationRadiusServers: [{ ipAddress: '10.2.2.2' }] },
      ],
      services: [
        { id: 'svc-site', serviceName: 'Corp', aaaPolicyId: 'p-site' },
        { id: 'svc-other', serviceName: 'Elsewhere', aaaPolicyId: 'p-other' },
      ],
      site: { siteName: 'HQ', deviceGroups: [{ profileId: 'prof1', apSerialNumbers: ['A1'] }] },
      profiles: { prof1: { radioIfList: [{ serviceId: 'svc-site', index: 1 }] } },
    });
    radiusProbe.mockResolvedValue({ outcome: 'refused' });
    const { alerts, evidence } = await runRadiusReachabilityCheck({ ...OPTS, siteId: 'site-1' });
    expect(alerts.map((a) => a.target)).toEqual(['10.1.1.1']);
    expect(evidence.scope).toBe('site HQ');
  });
});
