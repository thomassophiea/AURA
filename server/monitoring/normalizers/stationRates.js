/**
 * Station PHY-rate unit normalization — server mirror of src/lib/stationRates.ts
 * (keep the two in step; the rationale lives there).
 *
 * Gateway 10.x reports transmittedRate/receivedRate in bps, 11.01 in kbps.
 * The slowest 802.11 PHY rate is 1 Mbps, so a batch whose median nonzero rate
 * is below 1,000,000 must be kbps.
 */

const MIN_PHY_RATE_BPS = 1_000_000;

/** 1000 when the batch is in kbps, 1 when it is already bps (or empty). */
export function stationRateScale(rows) {
  const values = [];
  for (const r of rows || []) {
    for (const v of [r?.transmittedRate, r?.receivedRate]) {
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) values.push(v);
    }
  }
  if (values.length === 0) return 1;
  values.sort((a, b) => a - b);
  return values[Math.floor(values.length / 2)] < MIN_PHY_RATE_BPS ? 1000 : 1;
}

/** Rows with transmittedRate/receivedRate in bps; bps batches are returned as-is. */
export function normalizeStationRates(rows) {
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
