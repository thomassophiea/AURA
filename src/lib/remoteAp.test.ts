import { describe, it, expect } from 'vitest';
import { getTunnelPeer, isPrivateIPv4, isRemoteTunnelPeer } from './remoteAp';

// Shapes captured from /v1/state/aps/{serial} on the lab Gateway, 2026-11-26.
const campusState = {
  controllerApTunnelStatus: [
    { addr: '192.168.100.12', status: 'Normal', tunnel: 'Active' },
    { addr: 'None', status: 'None', tunnel: 'Backup' },
  ],
};
const remoteState = {
  controllerApTunnelStatus: [
    { addr: '203.0.113.24', status: 'Normal', tunnel: 'Active' },
    { addr: 'None', status: 'None', tunnel: 'Backup' },
  ],
};

describe('isPrivateIPv4', () => {
  it.each([
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.100.12',
    '127.0.0.1',
    '169.254.1.1',
    '100.64.0.1',
  ])('treats %s as private', (a) => expect(isPrivateIPv4(a)).toBe(true));
  it.each(['203.0.113.24', '172.32.0.1', '8.8.8.8', '100.128.0.1'])('treats %s as public', (a) =>
    expect(isPrivateIPv4(a)).toBe(false)
  );
  it('rejects malformed input', () => {
    expect(isPrivateIPv4('192.168.1.999')).toBe(false);
    expect(isPrivateIPv4('gateway.local')).toBe(false);
  });
});

describe('getTunnelPeer', () => {
  it('reads the active tunnel address', () => {
    expect(getTunnelPeer(campusState)).toBe('192.168.100.12');
    expect(getTunnelPeer(remoteState)).toBe('203.0.113.24');
  });
  it('ignores "None" placeholders and missing data', () => {
    expect(
      getTunnelPeer({ controllerApTunnelStatus: [{ addr: 'None', tunnel: 'Active' }] })
    ).toBeNull();
    expect(getTunnelPeer({})).toBeNull();
    expect(getTunnelPeer(null)).toBeNull();
  });
});

describe('isRemoteTunnelPeer', () => {
  it('flags an AP tunnelling to a public Gateway address', () => {
    expect(isRemoteTunnelPeer(getTunnelPeer(remoteState))).toBe(true);
  });
  it('keeps campus APs local', () => {
    expect(isRemoteTunnelPeer(getTunnelPeer(campusState))).toBe(false);
  });
  it('does not guess for unknown, hostname or IPv6 peers', () => {
    expect(isRemoteTunnelPeer(null)).toBe(false);
    expect(isRemoteTunnelPeer('gw.example.com')).toBe(false);
    expect(isRemoteTunnelPeer('2001:db8::1')).toBe(false);
  });
});
