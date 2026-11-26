import { useEffect, useState } from 'react';
import { apiService } from '../services/api';
import { getTunnelPeer, isRemoteTunnelPeer } from '../lib/remoteAp';

/**
 * Classify APs as remote (WAN-tunnelled) or campus by their tunnel peer.
 *
 * Costs one /v1/state/aps/{serial} read per AP (≈0.1 s each), so callers pass
 * only the APs whose classification changes what they show — e.g. the ones a
 * cable check would flag — not the whole fleet. Results are cached for the
 * session: whether an AP is remote does not change between page visits, and
 * pages here load on mount and do not poll.
 *
 * `remote[serial]` holds the public tunnel peer for a remote AP; `checked`
 * holds every serial whose classification is settled (a failed read settles
 * as "not shown to be remote" for this render only).
 */
const peerCache = new Map<string, string | null>();
const CONCURRENCY = 4;

export interface RemoteApClassification {
  remote: Record<string, string>;
  checked: Set<string>;
}

function snapshot(serials: string[], failed?: Set<string>): RemoteApClassification {
  const remote: Record<string, string> = {};
  const checked = new Set<string>();
  for (const sn of serials) {
    if (failed?.has(sn)) checked.add(sn);
    if (!peerCache.has(sn)) continue;
    checked.add(sn);
    const peer = peerCache.get(sn) ?? null;
    if (isRemoteTunnelPeer(peer)) remote[sn] = peer as string;
  }
  return { remote, checked };
}

export function useRemoteAps(serials: string[]): RemoteApClassification {
  const key = [...serials].sort().join('|');
  const [result, setResult] = useState<RemoteApClassification>(() => snapshot(serials));

  useEffect(() => {
    let cancelled = false;
    const wanted = key ? key.split('|') : [];
    const pending = wanted.filter((sn) => !peerCache.has(sn));
    setResult(snapshot(wanted));
    if (pending.length === 0) return;

    (async () => {
      let next = 0;
      // A failed read settles this render but is not cached, so the next
      // visit asks again instead of remembering an outage as "campus".
      const failed = new Set<string>();
      const worker = async () => {
        while (next < pending.length) {
          const sn = pending[next++];
          const state = await apiService.getAccessPointState(sn);
          if (state === null) failed.add(sn);
          else peerCache.set(sn, getTunnelPeer(state));
        }
      };
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, pending.length) }, worker));
      if (!cancelled) setResult(snapshot(wanted, failed));
    })();

    return () => {
      cancelled = true;
    };
  }, [key]);

  return result;
}

/** Test hook: forget cached classifications. */
export function __resetRemoteApCache(): void {
  peerCache.clear();
}
