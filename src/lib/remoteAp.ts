/**
 * Remote-AP detection.
 *
 * A remote AP reaches the Gateway across the WAN (an IPsec / NAT-traversed
 * tunnel from a branch or home office) instead of a campus switch. For those
 * APs the Gateway does not report real wired-link telemetry: `/v1/aps` and
 * `/v1/aps/query` return placeholder port values that flap between
 * `speedNA` and `speed10Mbps` + `halfDuplex` with `power: None`, none of which
 * describes the cable. Judging cable health from them invents a fault, so
 * every cable verdict must be withheld for a remote AP.
 *
 * The signal is the AP's tunnel peer in `/v1/state/aps/{serial}` →
 * `controllerApTunnelStatus[].addr`: a campus AP tunnels to the Gateway's LAN
 * address, a remote AP tunnels to the Gateway's PUBLIC address. Measured on
 * the lab Gateway 2026-11-26: four campus APs → 192.168.100.12, both EAL
 * APs → a public address. The bulk `/v1/state/aps` omits this field, so it
 * takes one per-AP read.
 */

/** True for RFC 1918, loopback, link-local and CGNAT IPv4 addresses. */
export function isPrivateIPv4(addr: string): boolean {
  const m = addr.trim().match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if ([a, b, Number(m[3]), Number(m[4])].some((n) => n > 255)) return false;
  return (
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

function isIPv4(addr: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(addr.trim());
}

interface TunnelStatusEntry {
  addr?: string | null;
  tunnel?: string | null;
  status?: string | null;
}

/**
 * The Gateway address the AP's active tunnel terminates on, or null when the
 * state record carries none (the field is absent, or every entry reads "None").
 */
export function getTunnelPeer(state: unknown): string | null {
  const list = (state as { controllerApTunnelStatus?: TunnelStatusEntry[] } | null)
    ?.controllerApTunnelStatus;
  if (!Array.isArray(list)) return null;
  const usable = list.filter(
    (t) => typeof t?.addr === 'string' && t.addr !== 'None' && t.addr.trim() !== ''
  );
  const active = usable.find((t) => t.tunnel === 'Active') ?? usable[0];
  return active?.addr?.trim() ?? null;
}

/**
 * Remote when the tunnel terminates on a public IPv4 address. A hostname or
 * IPv6 peer is not classified (returns false): nothing in the lab proves what
 * those look like, and a false "remote" would hide a real cable fault.
 */
export function isRemoteTunnelPeer(peer: string | null): boolean {
  if (!peer || !isIPv4(peer)) return false;
  return !isPrivateIPv4(peer);
}
