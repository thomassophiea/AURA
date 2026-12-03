/**
 * Per-AP report collector.
 *
 * The per-AP report (`PUT /v1/aps/{serial}/report` on 11.01,
 * `GET /v1/report/aps/{serial}` on 10.x) is the richest source AURA has — throughput, unique
 * clients, RSS baselines, power (in mW), channel utilization, noise — and it is
 * also by far the largest volume driver: roughly 18 series per AP. It is
 * therefore OFF by default (MONITORING_AP_REPORTS_ENABLED) and collected at a
 * coarser resolution than the site reports.
 */

import { normalizeReportResponse } from '../normalizers/reportNormalizer.js';
import { METRIC_FAMILIES } from '../metricRegistry.js';
import { planCollectionWindow } from '../backfill.js';
import { extractRows } from './sleCollector.js';
import { latestObservedAt } from './siteReportCollector.js';

export const COLLECTOR_NAME = 'ap_report';

const WIDGETS = [
  'throughputReport',
  'countOfUniqueUsersReport',
  'baseliningAPRss',
  'apPowerConsumptionTimeseries',
  'channelUtilization5',
  'channelUtilization2_4',
  'noisePerRadio',
];

/**
 * The 11.01 report API: `PUT /v1/aps/{serial}/report` with a JSON body. The old
 * `GET /v1/report/aps/{serial}` 404s on 11.01 for every AP, which is why no
 * `ap_report` sample was stored for over a week before 2026-12-03. Measured on
 * the lab Gateway: 0.4 s for all seven widgets, same response shape, and the
 * duration is the enum below with the Gateway's own bucket size.
 */
export const PUT_REPORT_WINDOWS = Object.freeze([
  { token: 'D_3h', hours: 3, bucketMinutes: 2 },
  { token: 'D_3d', hours: 72, bucketMinutes: 40 },
  { token: 'D_14d', hours: 336, bucketMinutes: 180 },
]);

/** Smallest 11.01 window that covers the gap since the cursor (all of retention on first contact). */
export function choosePutReportWindow(cursor, now, retentionDays) {
  const retentionHours = retentionDays * 24;
  const gapHours = cursor
    ? Math.min(Math.max(0, (now.getTime() - cursor.getTime()) / 3_600_000), retentionHours)
    : retentionHours;
  return (
    PUT_REPORT_WINDOWS.find((w) => w.hours >= gapHours) ??
    PUT_REPORT_WINDOWS[PUT_REPORT_WINDOWS.length - 1]
  );
}

export function buildApReportBody(durationToken) {
  return { widgets: WIDGETS.map((id) => ({ id })), duration: durationToken };
}

/** Which report API each source speaks, learned on first use. */
const reportApiStyle = new Map();

export function resetReportApiStyle() {
  reportApiStyle.clear();
}

export function buildApReportEndpoint(serial, duration, resolution) {
  const widgetList = encodeURIComponent(WIDGETS.join(','));
  return (
    `/v1/report/aps/${encodeURIComponent(serial)}` +
    `?duration=${duration}&resolution=${resolution}&widgetList=${widgetList}`
  );
}

/** Serial + site for each AP; APs with no serial cannot be keyed and are dropped. */
export function normalizeApList(payload) {
  return extractRows(payload, ['aps', 'accessPoints'])
    .map((row) => ({
      serial: row?.serialNumber ?? row?.serial ?? row?.apSerialNumber ?? null,
      siteId: row?.siteId ?? row?.site?.id ?? null,
      // XCC's AP query exposes the site as a NAME (`hostSite`), not an id. The
      // real site id is resolved from the site list so samples carry the same
      // site_id the UI filters on — without it, per-site energy/SLE views on a
      // specific site read blank.
      hostSite: row?.hostSite ?? row?.site?.name ?? null,
      status: row?.status ?? null,
    }))
    .filter((ap) => ap.serial);
}

/** Map site name → id from the controller's site list, to resolve AP `hostSite` names. */
export function buildSiteNameToIdMap(payload) {
  const map = new Map();
  for (const site of extractRows(payload, ['sites'])) {
    const id = site?.id ?? site?.siteId ?? null;
    const name = site?.name ?? site?.siteName ?? null;
    if (id && name) map.set(name, id);
  }
  return map;
}

export async function collectApReports({
  session,
  source,
  config,
  now = new Date(),
  getCursor,
  maxAps = 500,
  breaker = null,
}) {
  const reportTimeoutMs = (config.reportTimeoutSeconds ?? 45) * 1000;
  const partialFailures = [];
  const samples = [];
  const cursorAdvances = [];
  const notes = [];
  let endpointsTried = 1;

  const apsResponse = await session.get('/v1/aps/query');
  if (!apsResponse.ok) {
    return {
      samples: [],
      partialFailures,
      cursorAdvances,
      notes,
      endpointsTried,
      fatal: {
        errorClass: apsResponse.errorClass,
        summary: apsResponse.errorSummary,
        status: apsResponse.status,
      },
    };
  }

  const allAps = normalizeApList(apsResponse.data);

  // Resolve hostSite names to the site ids the UI filters on. Best-effort: a
  // missing site list leaves samples untagged rather than failing the run.
  let siteMap = new Map();
  const sitesResponse = await session.get('/v3/sites');
  endpointsTried += 1;
  if (sitesResponse.ok) {
    siteMap = buildSiteNameToIdMap(sitesResponse.data);
  } else {
    notes.push('Site list unavailable; AP report samples were not site-tagged this run.');
  }

  // An AP the Gateway does not have in service is not reporting, so its report
  // is an empty window that still costs the Gateway a full report pass. Its
  // absence is visible elsewhere (ap_health, energy_ap_state), not here.
  const reachable = allAps.filter((ap) => !ap.status || ap.status === 'InService');
  if (reachable.length < allAps.length) {
    notes.push(`${allAps.length - reachable.length} AP(s) not in service skipped.`);
  }

  const aps = reachable.slice(0, maxAps);
  if (reachable.length > aps.length) {
    // Never let a cap look like full coverage.
    notes.push(
      `AP report collection capped at ${maxAps} of ${reachable.length} APs; the remainder was not collected this run.`
    );
  }

  for (const ap of aps) {
    const scopeKey = `${source.id}:ap_report:${ap.serial}`;
    if (breaker?.isOpen(scopeKey, now.getTime())) {
      notes.push(`AP ${ap.serial} skipped: cooling down after repeated Gateway failures.`);
      continue;
    }

    const cursor = getCursor ? await getCursor(METRIC_FAMILIES.AP_REPORT, ap.serial) : null;
    const cursorAt = cursor?.lastObservedAt ? new Date(cursor.lastObservedAt) : null;

    let response = null;
    let bucketSeconds = null;

    if (reportApiStyle.get(source.id) !== 'legacy') {
      const window = choosePutReportWindow(cursorAt, now, config.retentionDays);
      response = await session.write(`/v1/aps/${encodeURIComponent(ap.serial)}/report`, {
        method: 'PUT',
        body: buildApReportBody(window.token),
        timeoutMs: reportTimeoutMs,
      });
      endpointsTried += 1;
      bucketSeconds = window.bucketMinutes * 60;
      if (response.status === 404 || response.status === 405) {
        // Pre-11.01 Gateway: no PUT form. Remember, and use the GET below.
        reportApiStyle.set(source.id, 'legacy');
        response = null;
      } else if (response.ok) {
        reportApiStyle.set(source.id, 'put');
      }
    }

    if (response === null) {
      const plan = planCollectionWindow({
        cursor: cursor?.lastObservedAt ?? null,
        now,
        capabilities: source.capabilities,
        retentionDays: config.retentionDays,
      });
      response = await session.get(
        buildApReportEndpoint(ap.serial, plan.duration, plan.resolution),
        { timeoutMs: reportTimeoutMs }
      );
      endpointsTried += 1;
      bucketSeconds = plan.resolution * 60;
    }

    if (!response.ok) {
      breaker?.recordFailure(scopeKey, now.getTime());
      partialFailures.push({
        scope: `ap:${ap.serial}`,
        errorClass: response.errorClass,
        summary: response.errorSummary,
      });
      continue;
    }
    breaker?.recordSuccess(scopeKey);

    const { samples: apSamples } = normalizeReportResponse(response.data, {
      monitoredSourceId: source.id,
      metricFamily: METRIC_FAMILIES.AP_REPORT,
      orgId: source.orgId,
      siteGroupId: source.siteGroupId,
      siteId: ap.siteId ?? siteMap.get(ap.hostSite) ?? null,
      deviceExternalId: ap.serial,
      collectedAt: now,
      retentionDays: config.retentionDays,
      bucketSeconds,
    });

    // D_14d reaches past retention; never store what cleanup would delete next.
    const retentionCutoff = now.getTime() - config.retentionDays * 86_400_000;
    const keptSamples = apSamples.filter((sample) => sample.observedAt.getTime() >= retentionCutoff);
    samples.push(...keptSamples);

    const latest = latestObservedAt(keptSamples);
    if (latest) {
      cursorAdvances.push({
        metricFamily: METRIC_FAMILIES.AP_REPORT,
        scopeKey: ap.serial,
        lastObservedAt: latest,
      });
    }
  }

  return { samples, partialFailures, cursorAdvances, notes, endpointsTried, fatal: null };
}
