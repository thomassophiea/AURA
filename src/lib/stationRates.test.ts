import { describe, it, expect } from 'vitest';
import { normalizeStationRates, stationRateScale } from './stationRates';

// Rows as served by an 11.01 Gateway (kbps), 2026-12-01.
const kbpsRows = [
  { macAddress: 'a', transmittedRate: 309200, receivedRate: 211370 },
  { macAddress: 'b', transmittedRate: 28203, receivedRate: 31722 },
  { macAddress: 'c', transmittedRate: 138672, receivedRate: 123723 },
  { macAddress: 'd', transmittedRate: 0, receivedRate: 0 }, // idle
];
// Rows as served by a 10.x Gateway (bps).
const bpsRows = [
  { macAddress: 'e', transmittedRate: 1_200_950_000, receivedRate: 6_000_000 },
  { macAddress: 'f', transmittedRate: 86_700_000, receivedRate: 72_200_000 },
];

describe('stationRateScale', () => {
  it('detects kbps when the median is below the 1 Mbps PHY floor', () => {
    expect(stationRateScale(kbpsRows)).toBe(1000);
  });
  it('leaves bps alone', () => {
    expect(stationRateScale(bpsRows)).toBe(1);
  });
  it('treats an empty or all-idle batch as bps', () => {
    expect(stationRateScale([])).toBe(1);
    expect(stationRateScale([{ transmittedRate: 0, receivedRate: 0 }])).toBe(1);
  });
  it('judges by median, so one multi-gig kbps client does not flip a batch', () => {
    expect(
      stationRateScale([...kbpsRows, { transmittedRate: 2_400_000, receivedRate: 2_000_000 }])
    ).toBe(1000);
  });
});

describe('normalizeStationRates', () => {
  it('converts kbps rows to bps and keeps other fields', () => {
    const out = normalizeStationRates(kbpsRows);
    expect(out[0]).toEqual({
      macAddress: 'a',
      transmittedRate: 309_200_000,
      receivedRate: 211_370_000,
    });
    expect(out[3]).toEqual({ macAddress: 'd', transmittedRate: 0, receivedRate: 0 });
    expect(kbpsRows[0].transmittedRate).toBe(309200); // input not mutated
  });
  it('returns bps batches untouched', () => {
    expect(normalizeStationRates(bpsRows)).toBe(bpsRows);
  });
  it('leaves rows without rate fields alone', () => {
    const rows = [{ macAddress: 'x', transmittedRate: 50000 }, { macAddress: 'y' }];
    expect(normalizeStationRates(rows)).toEqual([
      { macAddress: 'x', transmittedRate: 50_000_000 },
      { macAddress: 'y' },
    ]);
  });
});
