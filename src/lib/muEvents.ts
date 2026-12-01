/**
 * Client event timeline from the Gateway's `muEvent` station-report widget.
 *
 * This is the one client timeline the Gateway still serves (measured on
 * 11.01, 2026-12-01):
 *   - GET /v1/stations/events/{mac}             → 422 without a window, 500
 *                                                  "feature disabled" with one
 *   - GET /platformmanager/v2/logging/stations/events/query
 *                                                → 500 "Response is null" at 31 s
 *   - GET /v1/report/stations/{mac}             → 404 (never existed)
 *   - GET /v1/stations/{mac}/report?duration=3H&widgetList=muEvent
 *                                                → 200 in ~0.1 s  ← this one
 * Only `duration=3H` is accepted (24H → 500 after 31 s), but the widget
 * returns days of history regardless of the window.
 *
 * Shape: muEvent[0].statistics[] = { statName: 'Association' | 'Disassociation'
 * | 'Roaming' | 'Auth Problem', values: [{ timestamp, msg: { ApName, SSID,
 * Details, Timestamp } }] }. The value's own `timestamp` is a BUCKET and can sit
 * days away from the event — `msg.Timestamp` is the real event time.
 */
import type { StationEvent } from '../types/api';

interface MuEventValue {
  timestamp?: number | string;
  msg?: {
    ApName?: string;
    SSID?: string;
    Details?: string;
    Timestamp?: number | string;
  };
}

interface MuEventStatistic {
  statName?: string;
  values?: MuEventValue[];
}

const EVENT_TYPE: Record<string, string> = {
  association: 'Associate',
  disassociation: 'Disassociate',
  roaming: 'Roam',
  'auth problem': 'Auth Problem',
};

/** Pull `Key[value]` pairs out of a muEvent Details string. */
export function parseMuDetails(details: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!details) return out;
  for (const m of details.matchAll(/([A-Za-z_/]+)\[([^\]]*)\]/g)) {
    if (!(m[1] in out)) out[m[1]] = m[2];
  }
  return out;
}

function toMs(v: unknown): number | null {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  if (!Number.isFinite(n) || n <= 0) return null;
  return n < 1e10 ? n * 1000 : n;
}

/**
 * Flatten a station report into chronological StationEvents. Roams get
 * `previousAp` from the AP the client was last seen on, because the widget
 * names only the destination AP.
 */
export function parseMuEvents(report: unknown, macAddress: string): StationEvent[] {
  const blocks = (report as { muEvent?: { statistics?: MuEventStatistic[] }[] } | null)?.muEvent;
  if (!Array.isArray(blocks)) return [];

  const seen = new Set<string>();
  const events: (StationEvent & { _ms: number })[] = [];
  for (const block of blocks) {
    for (const stat of block?.statistics ?? []) {
      const statName = String(stat?.statName ?? '');
      const eventType = EVENT_TYPE[statName.toLowerCase()] ?? statName;
      for (const v of stat?.values ?? []) {
        const msg = v?.msg ?? {};
        const ms = toMs(msg.Timestamp) ?? toMs(v?.timestamp);
        if (ms === null) continue;
        const apName = msg.ApName ?? '';
        const key = `${statName}|${ms}|${apName}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const d = parseMuDetails(msg.Details);
        events.push({
          _ms: ms,
          id: `mu-${key}`,
          timestamp: String(ms),
          eventType,
          macAddress,
          apName,
          ssid: msg.SSID ?? d.Network ?? '',
          details: msg.Details ?? '',
          type: statName,
          ...(d.Cause ? { context: d.Cause } : {}),
          ...(d.Auth ? { authMethod: d.Auth } : {}),
        });
      }
    }
  }

  events.sort((a, b) => a._ms - b._ms);
  let lastAp = '';
  return events.map(({ _ms, ...e }) => {
    if (e.eventType === 'Roam' && lastAp && lastAp !== e.apName) e.previousAp = lastAp;
    if (e.apName) lastAp = e.apName;
    return e;
  });
}
