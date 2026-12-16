/**
 * 6 GHz band stability report: which clients on 6 GHz-enabled networks can use
 * 6 GHz, and whether they hold it or bounce between 6 GHz and 2.4/5 GHz.
 *
 * Scope is decided by configuration, not guesswork: a network is 6 GHz-enabled
 * when at least one AP profile binds it to radio 3 (the 6 GHz radio). Band
 * history comes from AURA's stored client samples (`/api/monitoring/band-stability`).
 */
import { apiService } from './api';
import type { Station } from './api';
import { buildMonitoringHeaders } from './monitoringHistory';

export type StabilityVerdict =
  | 'bouncing'
  | 'returned'
  | 'dropped_from_6ghz'
  | 'moved_to_6ghz'
  | 'steady_6ghz'
  | 'never_on_6ghz'
  | 'no_history';

export type Capability = 'confirmed' | 'wifi6_7' | 'not_capable';

export interface BandHistory {
  verdict: StabilityVerdict;
  currentBand: string | null;
  seenOnSix: boolean;
  sampleCount: number;
  firstSeen: string | null;
  lastSeen: string | null;
  bandChanges: number;
  leftSix: number;
  joinedSix: number;
  timeOnBandMs: Record<string, number>;
  segments?: { band: string; start: string; end: string; samples: number }[];
  transitions: { at: string; from: string; to: string }[];
  error?: string;
}

export interface StabilityRow {
  mac: string;
  hostName: string;
  network: string;
  apName: string;
  liveBand: string;
  protocol: string;
  capability: Capability;
  history: BandHistory | null;
  verdict: StabilityVerdict;
}

export interface SixGhzNetwork {
  id: string;
  name: string;
}

const BAND_BY_RADIO: Record<number, string> = { 1: '2.4GHz', 2: '5GHz', 3: '6GHz' };

/* eslint-disable @typescript-eslint/no-explicit-any -- Gateway rows are loosely typed */
export function liveBand(s: Station): string {
  const r = Number((s as any).radioId);
  return BAND_BY_RADIO[r] ?? ((s as any).band || 'Unknown');
}

export function classifyCapability(s: Station, history: BandHistory | null): Capability {
  if (liveBand(s) === '6GHz' || history?.seenOnSix) return 'confirmed';
  const proto = String(s.protocol ?? '').toLowerCase();
  // 6 GHz requires 802.11ax (6E) or 802.11be. Anything older cannot use it.
  if (/ax|be/.test(proto.replace('802.11', ''))) return 'wifi6_7';
  return 'not_capable';
}

/** Networks bound to radio 3 in any AP profile. */
export async function loadSixGhzNetworks(): Promise<SixGhzNetwork[]> {
  const [profiles, services] = await Promise.all([
    apiService.getProfiles(),
    apiService.getServices(),
  ]);
  const ids = new Set<string>();
  for (const p of profiles ?? []) {
    for (const r of (p as any)?.radioIfList ?? []) {
      if (Number(r?.index) === 3 && r?.serviceId) ids.add(String(r.serviceId));
    }
  }
  const byId = new Map((services ?? []).map((s: any) => [String(s.id), s]));
  return [...ids].map((id) => {
    const svc: any = byId.get(id);
    return { id, name: svc?.ssid || svc?.serviceName || svc?.name || id.slice(0, 8) };
  });
}

export function stationNetworkId(s: Station, nets: SixGhzNetwork[]): string | null {
  const sid = (s as any).serviceId;
  if (sid && nets.some((n) => n.id === sid)) return sid;
  const name = s.network || (s as any).ssid || (s as any).serviceName;
  const hit = name ? nets.find((n) => n.name === name) : undefined;
  return hit?.id ?? null;
}

export async function loadBandHistory(
  macs: string[],
  hours: number
): Promise<{ collected: boolean; reason?: string; clients: Record<string, BandHistory> }> {
  if (!macs.length) return { collected: true, clients: {} };
  const res = await fetch('/api/monitoring/band-stability', {
    method: 'POST',
    headers: { ...buildMonitoringHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ macs, hours }),
  });
  if (!res.ok) throw new Error(`Band history unavailable (HTTP ${res.status})`);
  return res.json();
}

export function buildRows(
  stations: Station[],
  nets: SixGhzNetwork[],
  history: Record<string, BandHistory>
): StabilityRow[] {
  const nameById = new Map(nets.map((n) => [n.id, n.name]));
  const rows: StabilityRow[] = [];
  for (const s of stations) {
    const netId = stationNetworkId(s, nets);
    if (!netId) continue;
    const h = history[s.macAddress] ?? null;
    const band = liveBand(s);
    let verdict: StabilityVerdict = h?.verdict ?? 'no_history';
    // Live state is newer than the last stored sample: a client on 6 GHz right
    // now has been on 6 GHz even if the collector has not caught it yet.
    if (band === '6GHz' && (verdict === 'never_on_6ghz' || verdict === 'no_history')) {
      verdict = h?.sampleCount ? 'moved_to_6ghz' : 'steady_6ghz';
    }
    rows.push({
      mac: s.macAddress,
      hostName: s.hostName || (s as any).dhcpHostName || '',
      network: nameById.get(netId) ?? netId,
      apName: s.apName || (s as any).accessPointName || '',
      liveBand: band,
      protocol: String(s.protocol ?? ''),
      capability: classifyCapability(s, h),
      history: h,
      verdict,
    });
  }
  const order: StabilityVerdict[] = [
    'bouncing',
    'returned',
    'dropped_from_6ghz',
    'moved_to_6ghz',
    'steady_6ghz',
    'never_on_6ghz',
    'no_history',
  ];
  return rows.sort((a, b) => order.indexOf(a.verdict) - order.indexOf(b.verdict));
}
/* eslint-enable @typescript-eslint/no-explicit-any */
