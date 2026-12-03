import https from 'node:https';

import { sanitizeMessage } from '../monitoring/errorSanitizer.js';

/**
 * Default agent for controller calls.
 *
 * Pooled and keep-alive: the collector, the sentinel checks and the aggregate
 * routes all call the controller repeatedly, and without an agent each call paid
 * a fresh TCP handshake and TLS negotiation. `rejectUnauthorized: false` is
 * unchanged behaviour — the controller presents a self-signed certificate and
 * every AURA path to it has always accepted that.
 */
const insecureAgent = new https.Agent({
  rejectUnauthorized: false,
  keepAlive: true,
  keepAliveMsecs: 15000,
  maxSockets: 32,
  maxFreeSockets: 8,
});

/**
 * Low-level XCC request.
 *
 * Returns the response envelope instead of throwing, so callers that need the
 * status code (to distinguish "gateway is down" from "our token expired", or to
 * probe which `duration` values a controller supports) can see it. `fetchXcc`
 * keeps the original throw-on-error behaviour for existing callers.
 *
 * @returns {Promise<{ ok: boolean, status: number, data: any, errorText: string|null }>}
 */
export async function requestXcc(path, options = {}) {
  const result = await requestXccRaw(path, options);
  const method = options.method ?? 'GET';
  if (method !== 'GET' || result.status !== 404) return result;
  const translated = translateLegacyReport(path);
  if (!translated) return result;

  // 11.01 removed GET /v1/report/{entity}/{id}: retry as the PUT that replaced it.
  const putOptions = { ...options, method: 'PUT', body: translated.body };
  let put = await requestXccRaw(translated.path, putOptions);
  if (put.status === 422) {
    // A widget the 11.01 enum lacks rejects the whole request. The error lists
    // the enum, so keep only the widgets it accepts and try once more.
    const allowed = allowedWidgetsFrom(put.errorText);
    if (allowed) {
      const widgets = translated.body.widgets.filter((w) => allowed.has(w.id));
      if (widgets.length > 0 && widgets.length < translated.body.widgets.length) {
        put = await requestXccRaw(translated.path, {
          ...putOptions,
          body: { ...translated.body, widgets },
        });
      }
    }
  }
  return put;
}

/**
 * Default widgets when a legacy caller named none (the PUT requires a list).
 * Only ids the 11.01 enum accepts.
 */
const DEFAULT_REPORT_WIDGETS = {
  aps: [
    'throughputReport',
    'countOfUniqueUsersReport',
    'baseliningAPRss',
    'apPowerConsumptionTimeseries',
    'channelUtilization5',
    'channelUtilization2_4',
    'noisePerRadio',
  ],
  sites: ['ulDlUsageTimeseries', 'ulDlThroughputTimeseries', 'uniqueClientsTotalScorecard', 'uniqueClientsPeakScorecard'],
  stations: ['throughputReport', 'rfQuality'],
  services: ['ulDlUsageTimeseries', 'ulDlThroughputTimeseries'],
  roles: ['ulDlUsageTimeseries', 'ulDlThroughputTimeseries'],
};

/** Legacy duration token → the 11.01 enum (smallest window that covers it). */
export function toReportDurationEnum(token) {
  const t = String(token ?? '3H').toUpperCase();
  const hours = { '15M': 0.25, '30M': 0.5, '1H': 1, '3H': 3, '12H': 12, '24H': 24, '1D': 24, '3D': 72, '7D': 168, '14D': 336, '30D': 720 }[t];
  if (hours === undefined || hours <= 3) return 'D_3h';
  if (hours <= 72) return 'D_3d';
  return 'D_14d';
}

/**
 * `/v1/report/{aps|sites|stations|services|roles}/{id}?…` → the 11.01
 * `PUT /v1/{entity}/{id}/report` with a JSON body. Null for any other path
 * (smartrf, flex, qoe and the collection-level reports are not translated).
 */
export function translateLegacyReport(path) {
  const match = /^\/v1\/report\/(aps|sites|stations|services|roles)\/([^/?]+)(?:\?(.*))?$/.exec(path);
  if (!match) return null;
  const [, entity, id, query = ''] = match;
  if (id === 'qoe' || id === 'flex') return null;
  const params = new URLSearchParams(query);
  const requested = (params.get('widgetList') ?? '')
    .split(',')
    .map((w) => w.trim())
    .filter(Boolean);
  const widgetSpecs = requested.length > 0 ? requested : DEFAULT_REPORT_WIDGETS[entity];
  const widgets = widgetSpecs
    .filter((w) => w.split('|')[0] !== 'apQoE')
    .map((w) => {
      const [widgetId, filter] = w.split('|');
      return filter && filter !== 'lg'
        ? { id: widgetId, filters: [filter.toLowerCase() === 'all' ? 'All' : `Filter_${filter}`] }
        : { id: widgetId };
    });
  return {
    path: `/v1/${entity}/${id}/report`,
    body: { widgets, duration: toReportDurationEnum(params.get('duration')) },
  };
}

function allowedWidgetsFrom(errorText) {
  const match = /ReportWidgetId[\s\S]*?Enum instance names: \[([^\]]+)\]/.exec(errorText ?? '');
  return match ? new Set(match[1].split(',').map((w) => w.trim())) : null;
}

async function requestXccRaw(
  path,
  { authToken, controllerUrl, fetchFn, method = 'GET', body = null, timeoutMs = null, agent = null } = {}
) {
  if (!controllerUrl) throw new Error('controllerUrl is required');
  const fn = fetchFn ?? globalThis.fetch;
  const url = `${controllerUrl}/management${path}`;

  const init = {
    method,
    headers: {
      ...(authToken ? { Authorization: authToken } : {}),
      'Content-Type': 'application/json',
    },
  };
  if (body !== null) init.body = typeof body === 'string' ? body : JSON.stringify(body);
  // Callers may supply their own agent (the collector honours
  // MONITORING_TLS_REJECT_UNAUTHORIZED); otherwise keep the permissive default
  // that the rest of AURA uses for self-signed controller certificates.
  if (!fetchFn && url.startsWith('https')) init.agent = agent ?? insecureAgent;

  // A hung controller must not hold a collector slot open indefinitely.
  let timer = null;
  if (timeoutMs) {
    const controller = new AbortController();
    init.signal = controller.signal;
    timer = setTimeout(() => controller.abort(), timeoutMs);
  }

  try {
    const resp = await fn(url, init);
    if (!resp.ok) {
      const errorText = await resp.text().catch(() => resp.statusText);
      return { ok: false, status: resp.status, data: null, errorText };
    }
    if (method === 'GET') {
      const data = await resp.json();
      return { ok: true, status: resp.status, data, errorText: null };
    }
    // A write (POST/PUT/DELETE) may come back 200/204 with an empty body —
    // resp.json() would throw on that, turning a successful write into a
    // reported failure. Parse defensively; GET keeps the strict path above
    // unchanged since every controller GET body is JSON.
    let data = null;
    try {
      const text = await resp.text();
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    return { ok: true, status: resp.status, data, errorText: null };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function fetchXcc(path, options = {}) {
  const result = await requestXcc(path, options);
  if (!result.ok) {
    // Response bodies echo request headers on some builds; sanitize before it
    // reaches a log or an error store.
    throw new Error(`${result.status} ${path}: ${sanitizeMessage(result.errorText)}`);
  }
  return result.data;
}
