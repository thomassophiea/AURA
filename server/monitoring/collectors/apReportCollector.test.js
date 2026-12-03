import { describe, it, expect } from 'vitest';

import { normalizeApList, buildSiteNameToIdMap } from './apReportCollector.js';

describe('normalizeApList', () => {
  it('extracts hostSite as the site name when no id is present', () => {
    const aps = normalizeApList([
      { serialNumber: 'AP-1', hostSite: 'PrimarySite' },
      { serialNumber: 'AP-2', siteId: 'uuid-2' },
    ]);
    expect(aps).toEqual([
      { serial: 'AP-1', siteId: null, hostSite: 'PrimarySite', status: null },
      { serial: 'AP-2', siteId: 'uuid-2', hostSite: null, status: null },
    ]);
  });

  it('drops rows without a serial', () => {
    expect(normalizeApList([{ hostSite: 'X' }])).toEqual([]);
  });
});

describe('buildSiteNameToIdMap', () => {
  it('maps site name to id from the site list', () => {
    const map = buildSiteNameToIdMap([
      { id: '84b3642f', name: 'PrimarySite' },
      { id: 'f85c4ebb', name: 'AFC LAB' },
      { id: null, name: 'ignored' },
    ]);
    expect(map.get('PrimarySite')).toBe('84b3642f');
    expect(map.get('AFC LAB')).toBe('f85c4ebb');
    expect(map.has('ignored')).toBe(false);
  });

  it('returns an empty map for an empty list', () => {
    expect(buildSiteNameToIdMap([]).size).toBe(0);
  });
});

describe('collectApReports — Gateway load', () => {
  const ok = (data) => ({ ok: true, status: 200, data, errorClass: null, errorSummary: null });
  const config = { retentionDays: 7, reportTimeoutSeconds: 45 };
  const source = { id: 'src', capabilities: { durations: { '3H': true } } };

  const fleet = async (path) => {
    if (path === '/v1/aps/query') {
      return ok([
        { serialNumber: 'UP', hostSite: 'HQ', status: 'InService' },
        { serialNumber: 'DOWN', hostSite: 'HQ', status: 'critical' },
      ]);
    }
    if (path === '/v3/sites') return ok([{ id: 's1', name: 'HQ' }]);
    return ok({});
  };

  it('skips APs that are not in service and uses the 11.01 PUT report with the long budget', async () => {
    const { collectApReports, resetReportApiStyle } = await import('./apReportCollector.js');
    resetReportApiStyle();
    const writes = [];
    const session = {
      get: fleet,
      write: async (path, opts) => {
        writes.push([path, opts]);
        return ok({});
      },
    };
    const result = await collectApReports({ session, source, config, now: new Date() });
    expect(writes.map(([p]) => p)).toEqual(['/v1/aps/UP/report']);
    expect(writes[0][1].method).toBe('PUT');
    expect(writes[0][1].timeoutMs).toBe(45_000);
    // First contact: cover retention (7 days) with the 14-day enum value.
    expect(writes[0][1].body.duration).toBe('D_14d');
    expect(writes[0][1].body.widgets).toContainEqual({ id: 'noisePerRadio' });
    expect(result.notes.join(' ')).toMatch(/1 AP\(s\) not in service skipped/);
  });

  it('asks for only the last 3 hours once a cursor is recent', async () => {
    const { collectApReports, resetReportApiStyle } = await import('./apReportCollector.js');
    resetReportApiStyle();
    const now = new Date('2026-12-03T16:00:00Z');
    const writes = [];
    const session = { get: fleet, write: async (p, o) => (writes.push(o), ok({})) };
    await collectApReports({
      session,
      source,
      config,
      now,
      getCursor: async () => ({ lastObservedAt: new Date('2026-12-03T15:45:00Z') }),
    });
    expect(writes[0].body.duration).toBe('D_3h');
  });

  it('drops samples older than retention from the 14-day window', async () => {
    const { collectApReports, resetReportApiStyle } = await import('./apReportCollector.js');
    resetReportApiStyle();
    const now = new Date('2026-12-03T16:00:00Z');
    const report = {
      noisePerRadio: [
        {
          reportType: 'Timeseries',
          statistics: [
            {
              statName: 'R1',
              unit: 'dBm',
              values: [
                { timestamp: now.getTime() - 10 * 86_400_000, value: '-95' },
                { timestamp: now.getTime() - 3_600_000, value: '-92' },
              ],
            },
          ],
        },
      ],
    };
    const session = { get: fleet, write: async () => ok(report) };
    const result = await collectApReports({ session, source, config, now });
    expect(result.samples.length).toBeGreaterThan(0);
    const cutoff = now.getTime() - 7 * 86_400_000;
    expect(result.samples.every((s) => s.observedAt.getTime() >= cutoff)).toBe(true);
  });

  it('falls back to the legacy GET when the Gateway has no PUT report (10.x)', async () => {
    const { collectApReports, resetReportApiStyle } = await import('./apReportCollector.js');
    resetReportApiStyle();
    const gets = [];
    const session = {
      get: async (path, opts) => {
        gets.push([path, opts]);
        return fleet(path);
      },
      write: async () => ({ ok: false, status: 404, data: null, errorClass: 'not_found', errorSummary: '404' }),
    };
    const result = await collectApReports({ session, source, config, now: new Date() });
    const reports = gets.filter(([p]) => p.startsWith('/v1/report/aps/'));
    expect(reports.map(([p]) => p.split('?')[0])).toEqual(['/v1/report/aps/UP']);
    expect(reports[0][1]).toEqual({ timeoutMs: 45_000 });
    expect(result.partialFailures).toEqual([]);
  });
});
