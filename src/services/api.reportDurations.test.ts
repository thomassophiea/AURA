/**
 * The controller's report `duration` is an enum — exactly 3H, 3D and 14D
 * answer; every other token 500s after ~31s (probed live 2026-09-01). These
 * tests pin the fetch layer's contract: requested windows map onto that enum,
 * and responses are trimmed back to the window actually asked for, so charts
 * never show more than their label claims.
 *
 * 11.01 (2026-12-03): the same enum is spelled D_3h / D_3d / D_14d and sent as
 * the JSON body of `PUT /v1/{aps,stations}/{id}/report`; the old GET 404s. A
 * 10.x Gateway answers the PUT with 404, and the GET form is used instead.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { apiService } from './api';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function fixture(now: number) {
  return {
    throughputReport: [
      {
        statistics: [
          {
            statName: 'Total',
            values: [
              { timestamp: now - 2 * DAY, value: '10' },
              { timestamp: now - HOUR, value: '20' },
            ],
          },
        ],
      },
    ],
    // Aggregate widget: no timestamps, must pass through untouched.
    topAppGroupsByThroughputReport: [
      { statistics: [{ name: 'Streaming', value: 5 }] },
    ],
  };
}

function mockResponse(now: number) {
  return {
    ok: true,
    json: async () => JSON.parse(JSON.stringify(fixture(now))),
  } as unknown as Response;
}

afterEach(() => {
  vi.restoreAllMocks();
  (apiService as unknown as { reportApiStyle: string | null }).reportApiStyle = null;
});

/** The duration sent by a PUT call (11.01 form). */
function putDuration(call: unknown[]): string {
  const init = call[1] as RequestInit;
  expect(init.method).toBe('PUT');
  return JSON.parse(init.body as string).duration;
}

describe('report duration mapping', () => {
  it('asks for 3D when the window is 24H, and trims back to 24 hours', async () => {
    const now = Date.now();
    const spy = vi
      .spyOn(apiService, 'makeAuthenticatedRequest')
      .mockResolvedValue(mockResponse(now));

    const data = await apiService.getClientInsights('AA:BB:CC:DD:EE:FF', '24H', 15, 'default');

    expect(spy.mock.calls[0][0]).toBe('/v1/stations/AA%3ABB%3ACC%3ADD%3AEE%3AFF/report');
    expect(putDuration(spy.mock.calls[0])).toBe('D_3d');

    const values = data.throughputReport![0].statistics[0].values!;
    expect(values).toHaveLength(1);
    expect(values[0].value).toBe('20');
    // Aggregates carry no timestamps and are kept as-is.
    expect(data.topAppGroupsByThroughputReport![0].statistics).toHaveLength(1);
  });

  it('passes a servable token through untrimmed', async () => {
    const now = Date.now();
    const spy = vi
      .spyOn(apiService, 'makeAuthenticatedRequest')
      .mockResolvedValue(mockResponse(now));

    const data = await apiService.getClientInsights('AA:BB:CC:DD:EE:FF', '3H', 15, 'default');

    expect(putDuration(spy.mock.calls[0])).toBe('D_3h');
    // No trim requested — the 2-day-old point survives.
    expect(data.throughputReport![0].statistics[0].values).toHaveLength(2);
  });

  it('maps sub-3H windows up to 3H and trims to the hour asked for', async () => {
    const now = Date.now();
    const spy = vi
      .spyOn(apiService, 'makeAuthenticatedRequest')
      .mockResolvedValue(mockResponse(now));

    const data = await apiService.getAccessPointInsights('SERIAL-1', '1H', 15);

    expect(spy.mock.calls[0][0]).toBe('/v1/aps/SERIAL-1/report');
    expect(putDuration(spy.mock.calls[0])).toBe('D_3h');
    const values = data.throughputReport![0].statistics[0].values!;
    // now-1h is exactly on the cutoff boundary; only it survives.
    expect(values.every((v: { timestamp: number }) => v.timestamp >= now - HOUR)).toBe(true);
  });

  it('maps 7D onto 14D', async () => {
    const spy = vi
      .spyOn(apiService, 'makeAuthenticatedRequest')
      .mockResolvedValue(mockResponse(Date.now()));

    await apiService.getClientInsights('AA:BB:CC:DD:EE:FF', '7D', 15, 'default');

    expect(putDuration(spy.mock.calls[0])).toBe('D_14d');
  });

  it('sends widget filters in the 11.01 body and drops apQoE, which 11.01 rejects', async () => {
    const spy = vi
      .spyOn(apiService, 'makeAuthenticatedRequest')
      .mockResolvedValue(mockResponse(Date.now()));

    await apiService.getAccessPointInsights('SERIAL-1', '3H', 15);

    const body = JSON.parse((spy.mock.calls[0][1] as RequestInit).body as string);
    expect(body.widgets).toContainEqual({ id: 'throughputReport', filters: ['All'] });
    expect(body.widgets).toContainEqual({ id: 'baseliningAPRss' });
    expect(body.widgets.map((w: { id: string }) => w.id)).not.toContain('apQoE');
  });

  it('falls back to the legacy GET on a pre-11.01 Gateway, and remembers it', async () => {
    const now = Date.now();
    const spy = vi
      .spyOn(apiService, 'makeAuthenticatedRequest')
      .mockResolvedValueOnce({ ok: false, status: 404 } as Response)
      .mockResolvedValue(mockResponse(now));

    await apiService.getAccessPointInsights('SERIAL-1', '24H', 60);
    expect(spy.mock.calls[1][0]).toMatch(/^\/v1\/report\/aps\/SERIAL-1\?.*duration=3D/);

    await apiService.getAccessPointInsights('SERIAL-1', '7D', 60);
    expect(spy).toHaveBeenCalledTimes(3);
    expect(spy.mock.calls[2][0]).toContain('duration=14D');
  });
});

describe('site reports on 11.01', () => {
  it('reads org-wide app insights with PUT /v3/sites/report', async () => {
    const spy = vi
      .spyOn(apiService as never, 'makeAuthenticatedRequest' as never)
      .mockResolvedValue(mockResponse(Date.now()) as never);
    const out = await apiService.getAppInsights('14D');
    const call = spy.mock.calls[0] as unknown[];
    expect(call[0]).toBe('/v3/sites/report');
    expect(putDuration(call)).toBe('D_14d');
    expect(out.topAppGroupsByThroughputReport).toHaveLength(1);
  });

  it('reads one site with PUT /v1/sites/{id}/report', async () => {
    const spy = vi
      .spyOn(apiService as never, 'makeAuthenticatedRequest' as never)
      .mockResolvedValue(mockResponse(Date.now()) as never);
    await apiService.getAppInsights('7D', 'site-1');
    const call = spy.mock.calls[0] as unknown[];
    expect(call[0]).toBe('/v1/sites/site-1/report');
    expect(putDuration(call)).toBe('D_14d');
  });

  it('trims site widget timeseries to the requested window', async () => {
    const now = Date.now();
    vi.spyOn(apiService as never, 'makeAuthenticatedRequest' as never).mockResolvedValue(
      mockResponse(now) as never
    );
    const data = await apiService.fetchWidgetData('site-1', ['throughputReport'], '24H');
    expect(data.throughputReport[0].statistics[0].values).toHaveLength(1);
  });

  it('falls back to the legacy org-wide GET on a 10.x Gateway', async () => {
    const spy = vi
      .spyOn(apiService as never, 'makeAuthenticatedRequest' as never)
      .mockResolvedValueOnce({ ok: false, status: 404 } as never)
      .mockResolvedValue(mockResponse(Date.now()) as never);
    await apiService.getAppInsights('14D');
    expect(String((spy.mock.calls[1] as unknown[])[0])).toMatch(/^\/v1\/report\/sites\?/);
  });
});
