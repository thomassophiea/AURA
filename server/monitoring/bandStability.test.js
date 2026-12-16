import { describe, it, expect } from 'vitest';
import { analyzeClientBands } from './bandStability.js';

const at = (min, band) => ({
  observedAt: new Date(Date.UTC(2026, 11, 16, 15, 0) + min * 60000).toISOString(),
  dimensions: { band },
});

describe('analyzeClientBands', () => {
  it('flags a client that keeps leaving and rejoining 6 GHz as bouncing', () => {
    const r = analyzeClientBands([at(0, '6GHz'), at(5, '5GHz'), at(10, '6GHz'), at(15, '5GHz')]);
    expect(r.verdict).toBe('bouncing');
    expect(r.bandChanges).toBe(3);
    expect(r.leftSix).toBe(2);
    expect(r.joinedSix).toBe(1);
  });
  it('reads a client that only ever sat on 6 GHz as steady', () => {
    expect(analyzeClientBands([at(0, '6GHz'), at(5, '6GHz')]).verdict).toBe('steady_6ghz');
  });
  it('separates a single drop from bouncing', () => {
    expect(analyzeClientBands([at(0, '6GHz'), at(5, '5GHz')]).verdict).toBe('dropped_from_6ghz');
  });
  it('counts duplicate same-instant samples once', () => {
    const r = analyzeClientBands([at(0, '5GHz'), at(0, '5GHz'), at(5, '5GHz')]);
    expect(r.sampleCount).toBe(2);
    expect(r.verdict).toBe('never_on_6ghz');
  });
  it('does not attribute a long gap to any band', () => {
    const r = analyzeClientBands([at(0, '6GHz'), at(60, '6GHz')]);
    expect(r.timeOnBandMs['6GHz'] ?? 0).toBe(0);
  });
  it('says no history rather than steady when empty', () => {
    expect(analyzeClientBands([]).verdict).toBe('no_history');
  });
});
