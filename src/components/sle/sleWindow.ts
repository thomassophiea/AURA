/**
 * Summary of an SLE trend over an operator-selected time window.
 *
 * Stored history keeps, per sample, only the success count and the number of
 * clients in scope (numerator/denominator) — not which clients failed or why.
 * So a past window can honestly answer "how good was it, how bad did it get,
 * how many clients were hit, how long was it degraded", and nothing about
 * individual clients or causes; those panels describe the live state.
 */
import { getSLEStatus } from '../../types/sle';
import type { SLETimeSeriesPoint } from '../../types/sle';

export interface SLEWindowSummary {
  startTs: number;
  endTs: number;
  sampleCount: number;
  /** Client-weighted success: Σ(total − affected) / Σ total over the window. */
  successRate: number;
  worst: SLETimeSeriesPoint;
  best: SLETimeSeriesPoint;
  /** Last minus first sample, in percentage points. */
  delta: number;
  peakAffected: number;
  /** Σ affected across samples — client-samples, one per client per collection. */
  affectedClientSamples: number;
  /** Share of samples (0–100) whose score fell in each status band. */
  statusShare: { good: number; warn: number; poor: number };
}

/**
 * Summarize points[from..to] (inclusive, either order). Returns null when the
 * window holds fewer than two samples — a single sample is a point, not a window.
 */
export function summarizeWindow(
  points: readonly SLETimeSeriesPoint[],
  from: number,
  to: number
): SLEWindowSummary | null {
  const lo = Math.max(0, Math.min(from, to));
  const hi = Math.min(points.length - 1, Math.max(from, to));
  if (hi - lo < 1) return null;
  const slice = points.slice(lo, hi + 1);

  let total = 0;
  let affected = 0;
  let worst = slice[0];
  let best = slice[0];
  let peakAffected = 0;
  const bands = { good: 0, warn: 0, poor: 0 };
  for (const p of slice) {
    total += p.totalClients;
    affected += p.affectedClients;
    if (p.successRate < worst.successRate) worst = p;
    if (p.successRate > best.successRate) best = p;
    peakAffected = Math.max(peakAffected, p.affectedClients);
    bands[getSLEStatus(p.successRate)] += 1;
  }

  const meanRate = slice.reduce((s, p) => s + p.successRate, 0) / slice.length;
  const share = (n: number) => (n / slice.length) * 100;

  return {
    startTs: slice[0].timestamp,
    endTs: slice[slice.length - 1].timestamp,
    sampleCount: slice.length,
    // Fall back to the plain mean when the samples carry no client counts.
    successRate: total > 0 ? ((total - affected) / total) * 100 : meanRate,
    worst,
    best,
    delta: slice[slice.length - 1].successRate - slice[0].successRate,
    peakAffected,
    affectedClientSamples: affected,
    statusShare: { good: share(bands.good), warn: share(bands.warn), poor: share(bands.poor) },
  };
}

/** "2h 15m", "3d 4h", "45m" — the span between two epoch-ms instants. */
export function formatSpan(ms: number): string {
  const mins = Math.max(0, Math.round(ms / 60000));
  const d = Math.floor(mins / 1440);
  const h = Math.floor((mins % 1440) / 60);
  const m = mins % 60;
  if (d > 0) return h > 0 ? `${d}d ${h}h` : `${d}d`;
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  return `${m}m`;
}
