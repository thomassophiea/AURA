import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../validationEngine/xccClient.js', () => ({ fetchXcc: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal();
  const exec = vi.fn();
  return { ...real, default: { ...real, exec }, exec };
});
vi.mock('./netProbe.js', async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    pingHost: vi.fn(),
    icmpAvailable: vi.fn(async () => true),
    probeVantage: vi.fn(() => 'lan'),
  };
});

import { exec } from 'node:child_process';
import { fetchXcc } from '../../validationEngine/xccClient.js';
import { pingHost, icmpAvailable, probeVantage } from './netProbe.js';
import { runDhcpReachabilityCheck } from './dhcpReachabilityCheck.js';

const OPTS = { authToken: 'x', controllerUrl: 'http://test' };

function topologies(list) {
  fetchXcc.mockImplementation(async (path) => (path === '/v1/topologies' ? list : []));
}

beforeEach(() => {
  fetchXcc.mockReset();
  pingHost.mockReset();
  icmpAvailable.mockResolvedValue(true);
  probeVantage.mockReturnValue('lan');
});

describe('dhcpReachabilityCheck', () => {
  it('never hands a relay-server string to a shell', async () => {
    topologies([
      {
        name: 'Evil',
        vlanid: 9,
        dhcpMode: 'DHCPRelay',
        dhcpRelayServers: '$(touch${IFS}/tmp/pwned)',
      },
    ]);
    pingHost.mockResolvedValue(false);
    const { alerts } = await runDhcpReachabilityCheck(OPTS);
    expect(exec).not.toHaveBeenCalled();
    expect(pingHost).not.toHaveBeenCalled(); // rejected before any probe
    expect(alerts[0].severity).toBe('warning');
  });

  it('is critical when a public relay server does not answer', async () => {
    topologies([
      { name: 'Corp', vlanid: 10, dhcpMode: 'DHCPRelay', dhcpRelayServers: '203.0.113.7' },
    ]);
    pingHost.mockResolvedValue(false);
    const { alerts } = await runDhcpReachabilityCheck(OPTS);
    expect(alerts[0].severity).toBe('critical');
  });

  it('marks a private relay as unverified when AURA is cloud-hosted', async () => {
    probeVantage.mockReturnValue('cloud');
    topologies([{ name: 'Corp', vlanid: 10, dhcpMode: 'DHCPRelay', dhcpRelayServers: '10.0.0.2' }]);
    pingHost.mockResolvedValue(false);
    const { alerts } = await runDhcpReachabilityCheck(OPTS);
    expect(alerts[0].severity).toBe('info');
  });

  it('marks everything unverified when the AURA host cannot send ICMP', async () => {
    icmpAvailable.mockResolvedValue(false);
    topologies([
      {
        name: 'Local',
        vlanid: 20,
        dhcpMode: 'DHCPServer',
        dhcpStartIpRange: '10.0.20.10',
        dhcpEndIpRange: '10.0.20.200',
        gateway: '10.0.20.1',
      },
    ]);
    const { alerts } = await runDhcpReachabilityCheck(OPTS);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].severity).toBe('info');
    expect(pingHost).not.toHaveBeenCalled();
  });
});
