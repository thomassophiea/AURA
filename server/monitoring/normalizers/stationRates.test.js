import { describe, it, expect } from 'vitest';
import { normalizeStationRates, stationRateScale } from './stationRates.js';

describe('server stationRates', () => {
  it('converts an 11.01 kbps batch to bps', () => {
    const rows = [
      { transmittedRate: 309200, receivedRate: 211370 },
      { transmittedRate: 28203, receivedRate: 31722 },
    ];
    expect(stationRateScale(rows)).toBe(1000);
    expect(normalizeStationRates(rows)[0]).toEqual({
      transmittedRate: 309_200_000,
      receivedRate: 211_370_000,
    });
  });
  it('returns a 10.x bps batch untouched', () => {
    const rows = [{ transmittedRate: 1_200_950_000, receivedRate: 6_000_000 }];
    expect(normalizeStationRates(rows)).toBe(rows);
  });
});
