/**
 * Station PHY-rate unit normalization.
 *
 * `transmittedRate` / `receivedRate` on Gateway station rows are the
 * negotiated PHY rates, but the UNIT depends on the Gateway build: 10.x
 * reported bps (a 1.2 Gbps client read 1_200_950_000), while 11.01 reports
 * kbps (an 802.11ac 40 MHz client at -51 dBm reads 309200 = 309 Mbps;
 * measured on two 11.01 Gateways, 2026-12-01). Every consumer in AURA assumes
 * bps, so on 11.01 every client looked slower than 1 Mbps and the Throughput
 * SLE read 0%.
 *
 * Detection is physical, not version-based: the slowest 802.11 PHY rate is
 * 1 Mbps = 1,000,000 bps, so a batch whose median nonzero rate is below that
 * cannot be bps — it is kbps. A batch must be judged together because a single
 * value of, say, 2,400,000 is 2.4 Mbps in bps but 2.4 Gbps in kbps.
 *
 * Mirror: server/monitoring/normalizers/stationRates.js (keep the two in step).
 */

const MIN_PHY_RATE_BPS = 1_000_000;

interface RateRow {
  transmittedRate?: number | null;
  receivedRate?: number | null;
}

/** 1000 when the batch is in kbps, 1 when it is already bps (or empty). */
export function stationRateScale(rows: readonly RateRow[]): number {
  const values: number[] = [];
  for (const r of rows) {
    for (const v of [r?.transmittedRate, r?.receivedRate]) {
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) values.push(v);
    }
  }
  if (values.length === 0) return 1;
  values.sort((a, b) => a - b);
  const median = values[Math.floor(values.length / 2)];
  return median < MIN_PHY_RATE_BPS ? 1000 : 1;
}

/**
 * Return rows with `transmittedRate` / `receivedRate` in bps. Rows already in
 * bps come back unchanged (same objects); kbps rows are shallow-copied.
 */
export function normalizeStationRates<T extends RateRow>(rows: T[]): T[] {
  if (!Array.isArray(rows)) return rows;
  const scale = stationRateScale(rows);
  if (scale === 1) return rows;
  return rows.map((r) => {
    if (!r || typeof r !== 'object') return r;
    const out = { ...r };
    if (typeof r.transmittedRate === 'number') out.transmittedRate = r.transmittedRate * scale;
    if (typeof r.receivedRate === 'number') out.receivedRate = r.receivedRate * scale;
    return out;
  });
}
