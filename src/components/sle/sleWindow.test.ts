import { describe, it, expect } from 'vitest';
import { formatSpan, summarizeWindow } from './sleWindow';
import type { SLETimeSeriesPoint } from '../../types/sle';

const H = 3_600_000;
const pt = (h: number, rate: number, total: number, affected: number): SLETimeSeriesPoint => ({
  timestamp: h * H,
  time: `${h}:00`,
  successRate: rate,
  totalClients: total,
  affectedClients: affected,
});

const points = [
  pt(0, 100, 30, 0),
  pt(1, 90, 30, 3),
  pt(2, 70, 20, 6),
  pt(3, 96, 25, 1),
  pt(4, 100, 30, 0),
];

describe('summarizeWindow', () => {
  it('summarizes an inclusive window, in either drag direction', () => {
    const a = summarizeWindow(points, 1, 3)!;
    expect(summarizeWindow(points, 3, 1)).toEqual(a);
    expect(a.sampleCount).toBe(3);
    expect(a.startTs).toBe(1 * H);
    expect(a.endTs).toBe(3 * H);
  });

  it('weights success by clients in scope', () => {
    const s = summarizeWindow(points, 1, 3)!;
    // (27 + 14 + 24) / (30 + 20 + 25) = 65 / 75
    expect(s.successRate).toBeCloseTo((65 / 75) * 100, 5);
  });

  it('finds worst/best, delta, peak and affected client-samples', () => {
    const s = summarizeWindow(points, 0, 4)!;
    expect(s.worst.time).toBe('2:00');
    expect(s.best.successRate).toBe(100);
    expect(s.delta).toBe(0);
    expect(s.peakAffected).toBe(6);
    expect(s.affectedClientSamples).toBe(10);
  });

  it('splits time across status bands', () => {
    const s = summarizeWindow(points, 0, 4)!;
    expect(s.statusShare).toEqual({ good: 60, warn: 20, poor: 20 });
  });

  it('falls back to the plain mean when no client counts exist', () => {
    const bare = [pt(0, 80, 0, 0), pt(1, 100, 0, 0)];
    expect(summarizeWindow(bare, 0, 1)!.successRate).toBe(90);
  });

  it('refuses a single-sample or out-of-range window', () => {
    expect(summarizeWindow(points, 2, 2)).toBeNull();
    expect(summarizeWindow([], 0, 3)).toBeNull();
    expect(summarizeWindow(points, 3, 99)!.sampleCount).toBe(2);
  });
});

describe('formatSpan', () => {
  it('formats minutes, hours and days', () => {
    expect(formatSpan(45 * 60000)).toBe('45m');
    expect(formatSpan(2 * H + 15 * 60000)).toBe('2h 15m');
    expect(formatSpan(3 * H)).toBe('3h');
    expect(formatSpan(76 * H)).toBe('3d 4h');
  });
});
