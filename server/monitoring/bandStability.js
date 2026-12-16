/**
 * 6 GHz band stability analysis: is a client holding 6 GHz, or bouncing
 * between 6 GHz and the lower bands?
 *
 * Input is the client collector's stored samples. Each one carries the band
 * the client was on when it was sampled (`dimensions.band`, from RadioID 1/2/3).
 * The timeline is reduced to band SEGMENTS (consecutive samples on the same
 * band). A transition is the boundary between two segments.
 *
 * What this cannot see: a band change and a change back between two collection
 * runs. Resolution is the collector cadence, and the report says so rather
 * than implying a steady client was proven steady between samples.
 */

export const SIX = '6GHz';

/** A gap this long between samples is "not observed", not time on a band. */
export const MAX_ATTRIBUTABLE_GAP_MS = 15 * 60 * 1000;

/**
 * @param {Array<{observedAt: string|Date, dimensions?: {band?: string|null}, wlanExternalId?: string|null, deviceExternalId?: string|null}>} points
 */
export function analyzeClientBands(points) {
  const samples = (points ?? [])
    .map((p) => ({
      t: new Date(p.observedAt).getTime(),
      band: p.dimensions?.band ?? null,
      ap: p.deviceExternalId ?? null,
      wlan: p.wlanExternalId ?? null,
    }))
    .filter((s) => Number.isFinite(s.t) && s.band)
    .sort((a, b) => a.t - b.t);

  // Several metrics share one observation timestamp; keep one sample per instant.
  const deduped = [];
  for (const s of samples) {
    const prev = deduped[deduped.length - 1];
    if (prev && prev.t === s.t && prev.band === s.band) continue;
    deduped.push(s);
  }

  const segments = [];
  for (const s of deduped) {
    const last = segments[segments.length - 1];
    if (last && last.band === s.band) {
      last.end = s.t;
      last.samples += 1;
    } else {
      segments.push({ band: s.band, start: s.t, end: s.t, samples: 1, ap: s.ap });
    }
  }

  const timeOnBandMs = {};
  for (let i = 0; i < deduped.length - 1; i++) {
    const gap = deduped[i + 1].t - deduped[i].t;
    if (gap > MAX_ATTRIBUTABLE_GAP_MS) continue;
    timeOnBandMs[deduped[i].band] = (timeOnBandMs[deduped[i].band] ?? 0) + gap;
  }

  const transitions = [];
  for (let i = 1; i < segments.length; i++) {
    transitions.push({
      at: new Date(segments[i].start).toISOString(),
      from: segments[i - 1].band,
      to: segments[i].band,
      fromAp: segments[i - 1].ap,
      toAp: segments[i].ap,
    });
  }

  const leftSix = transitions.filter((t) => t.from === SIX).length;
  const joinedSix = transitions.filter((t) => t.to === SIX).length;
  const sixTransitions = leftSix + joinedSix;
  const seenOnSix = segments.some((s) => s.band === SIX);
  const currentBand = segments.length ? segments[segments.length - 1].band : null;

  let verdict;
  if (!deduped.length) verdict = 'no_history';
  else if (!seenOnSix) verdict = 'never_on_6ghz';
  else if (leftSix >= 1 && joinedSix >= 1 && sixTransitions >= 3) verdict = 'bouncing';
  else if (leftSix >= 1 && joinedSix >= 1) verdict = 'returned';
  else if (leftSix >= 1) verdict = 'dropped_from_6ghz';
  else if (joinedSix >= 1) verdict = 'moved_to_6ghz';
  else verdict = 'steady_6ghz';

  return {
    verdict,
    currentBand,
    seenOnSix,
    sampleCount: deduped.length,
    firstSeen: deduped.length ? new Date(deduped[0].t).toISOString() : null,
    lastSeen: deduped.length ? new Date(deduped[deduped.length - 1].t).toISOString() : null,
    bandChanges: transitions.length,
    leftSix,
    joinedSix,
    timeOnBandMs,
    segments: segments.map((s) => ({
      band: s.band,
      start: new Date(s.start).toISOString(),
      end: new Date(s.end).toISOString(),
      samples: s.samples,
    })),
    transitions: transitions.slice(-50),
  };
}
