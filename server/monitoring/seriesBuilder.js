/**
 * Turns flat sample rows into chart-ready series with explicit gaps.
 *
 * The gap logic is the point of this module. A period with no observation must
 * reach the UI as an absence, not as a zero and not as a straight line between
 * the surrounding points — a chart that interpolates across a two-day gateway
 * outage tells the operator the network was fine.
 */

/**
 * Freshness of a value, given when it was observed and when we last heard from
 * the source at all.
 *
 * @returns {'fresh'|'stale'|'offline'|'unknown'}
 */
export function classifyFreshness({ observedAt, lastSuccessAt, consecutiveFailures, now, staleAfterSeconds }) {
  if (!observedAt) return 'unknown';

  const ageSeconds = (now.getTime() - new Date(observedAt).getTime()) / 1000;
  const sourceIsFailing = (consecutiveFailures ?? 0) > 0;
  const contactAgeSeconds = lastSuccessAt
    ? (now.getTime() - new Date(lastSuccessAt).getTime()) / 1000
    : Infinity;

  // Failing source with no recent contact: the data is stored history, and the
  // UI must not call it live.
  if (sourceIsFailing && contactAgeSeconds > staleAfterSeconds) return 'offline';
  if (ageSeconds > staleAfterSeconds) return 'stale';
  return 'fresh';
}

/** Stable identity for a series across points. */
function seriesKey(point) {
  return JSON.stringify([
    point.monitoredSourceId,
    point.siteId ?? null,
    point.deviceExternalId ?? null,
    point.radioExternalId ?? null,
    point.wlanExternalId ?? null,
    point.metricFamily,
    point.metricName,
    point.dimensions ?? {},
  ]);
}

/**
 * Detect gaps in an ordered point list.
 *
 * `expectedIntervalSeconds` is the cadence we believe the series has; a jump of
 * more than `gapFactor` times that is reported as a gap. Without an expected
 * interval, each jump is judged against the spacing of its neighbours, which
 * adapts to whatever resolution the Gateway returned for that stretch.
 */
export function detectGaps(points, { expectedIntervalSeconds = null, gapFactor = 2.5 } = {}) {
  if (!Array.isArray(points) || points.length < 2) return [];

  const times = points.map((p) => new Date(p.observedAt).getTime()).sort((a, b) => a - b);

  const deltas = [];
  for (let i = 1; i < times.length; i += 1) deltas.push(times[i] - times[i - 1]);

  // A declared cadence is authoritative.
  if (expectedIntervalSeconds) {
    return collectGaps(times, deltas, () => expectedIntervalSeconds * 1000 * gapFactor);
  }

  // Otherwise the cadence is judged LOCALLY, from the neighbouring intervals.
  // One global figure cannot serve a series whose resolution changes along it,
  // and stored report history does exactly that: the Gateway serves the last
  // 3 h in 2-minute buckets, the last 3 days in 40-minute buckets and 14 days in
  // 3-hour buckets. A global cadence of 2 minutes flagged every older bucket as
  // a gap. Each side's cadence is the median of up to three intervals on that
  // side, never including the interval being judged (so an outage cannot vouch
  // for itself), and the coarser side wins, so the last bucket before a change
  // in resolution is not mistaken for missing data.
  const WINDOW = 3;
  const median = (arr) => {
    if (!arr.length) return null;
    const sorted = [...arr].sort((a, b) => a - b);
    return sorted[Math.floor((sorted.length - 1) / 2)]; // lower median
  };
  return collectGaps(times, deltas, (i) => {
    const before = median(deltas.slice(Math.max(0, i - WINDOW), i));
    const after = median(deltas.slice(i + 1, i + 1 + WINDOW));
    const cadence = Math.max(before ?? 0, after ?? 0);
    return cadence > 0 ? cadence * gapFactor : Infinity;
  });
}

function collectGaps(times, deltas, thresholdFor) {
  const gaps = [];
  for (let i = 0; i < deltas.length; i += 1) {
    const threshold = thresholdFor(i);
    if (!(threshold > 0) || !Number.isFinite(deltas[i])) continue;
    if (deltas[i] > threshold) {
      gaps.push({
        from: new Date(times[i]).toISOString(),
        to: new Date(times[i + 1]).toISOString(),
        durationSeconds: Math.round(deltas[i] / 1000),
      });
    }
  }
  return gaps;
}

/**
 * Group points into series and attach gap metadata.
 *
 * @returns {Array<{ key: object, unit: string|null, metricKind: string,
 *                   points: object[], gaps: object[] }>}
 */
export function buildSeries(points, { expectedIntervalSeconds = null } = {}) {
  const grouped = new Map();

  for (const point of points ?? []) {
    const key = seriesKey(point);
    if (!grouped.has(key)) {
      grouped.set(key, {
        key: {
          monitoredSourceId: point.monitoredSourceId,
          siteId: point.siteId ?? null,
          deviceExternalId: point.deviceExternalId ?? null,
          radioExternalId: point.radioExternalId ?? null,
          wlanExternalId: point.wlanExternalId ?? null,
          metricFamily: point.metricFamily,
          metricName: point.metricName,
          dimensions: point.dimensions ?? {},
        },
        unit: point.unit ?? null,
        metricKind: point.metricKind ?? 'gauge',
        points: [],
      });
    }
    const series = grouped.get(key);
    // Emit only the fields this point actually carries.
    //
    // A 24-hour history request returns the 20,000-point cap spread over ~69
    // series, and for gauge families every point had four fields that were
    // always null or always the default — about 2.7 MB on the wire, most of it
    // `"numerator":null,"denominator":null,"sampleCount":null`. Consumers already
    // guard with `Number.isFinite(...)`, for which an absent field behaves
    // exactly like an explicit null, and nothing reads `qualityState` off a
    // history point. Ratio families still send numerator/denominator, which is
    // what weighted re-aggregation needs.
    const emitted = {
      observedAt: new Date(point.observedAt).toISOString(),
      value: point.numericValue,
    };
    if (point.numerator !== null && point.numerator !== undefined) {
      emitted.numerator = point.numerator;
    }
    if (point.denominator !== null && point.denominator !== undefined) {
      emitted.denominator = point.denominator;
    }
    if (point.sampleCount !== null && point.sampleCount !== undefined) {
      emitted.sampleCount = point.sampleCount;
    }
    if (point.qualityState && point.qualityState !== 'observed') {
      emitted.qualityState = point.qualityState;
    }
    series.points.push(emitted);
  }

  return [...grouped.values()].map((series) => {
    series.points.sort((a, b) => a.observedAt.localeCompare(b.observedAt));
    return {
      ...series,
      gaps: detectGaps(
        series.points.map((p) => ({ observedAt: p.observedAt })),
        { expectedIntervalSeconds }
      ),
    };
  });
}

/**
 * Weighted aggregate of a percentage series.
 *
 * Averaging stored percentages would weight a 3-client site the same as a
 * 300-client one; recomputing from numerator/denominator does not. Returns null
 * when the parts were never stored, rather than falling back to a wrong number.
 */
export function aggregatePercentage(points) {
  let numerator = 0;
  let denominator = 0;
  let usable = 0;

  for (const point of points ?? []) {
    if (Number.isFinite(point.numerator) && Number.isFinite(point.denominator)) {
      numerator += point.numerator;
      denominator += point.denominator;
      usable += 1;
    }
  }

  if (usable === 0 || denominator === 0) return null;
  return {
    value: parseFloat(((numerator / denominator) * 100).toFixed(1)),
    numerator,
    denominator,
    pointsUsed: usable,
  };
}
