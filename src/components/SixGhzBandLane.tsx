import type { BandHistory } from '../services/sixGhzBandStability';

/** Band colours shared by the lane and its legend. */
export const BAND_STYLE: Record<string, { bar: string; label: string }> = {
  '6GHz': { bar: 'bg-violet-500', label: '6 GHz' },
  '5GHz': { bar: 'bg-sky-500', label: '5 GHz' },
  '2.4GHz': { bar: 'bg-amber-500', label: '2.4 GHz' },
};

interface SixGhzBandLaneProps {
  history: BandHistory | null;
  liveBand: string;
  windowStart: number;
  windowEnd: number;
}

/**
 * One client's band over the window, Roaming-Trail style: a lane with a
 * coloured block per band segment and a tick at every band change. Grey is
 * "not observed", never filled in as a band.
 */
export function SixGhzBandLane({ history, liveBand, windowStart, windowEnd }: SixGhzBandLaneProps) {
  const span = Math.max(windowEnd - windowStart, 1);
  const pos = (t: number) => Math.min(Math.max(((t - windowStart) / span) * 100, 0), 100);
  const segs = history?.segments ?? [];
  const lastEnd = segs.length ? new Date(segs[segs.length - 1].end).getTime() : null;

  return (
    <div className="relative h-7 w-full rounded bg-muted/40">
      {segs.map((s, i) => {
        const start = new Date(s.start).getTime();
        // A segment runs until the next one starts (or its own last sample).
        const next = segs[i + 1] ? new Date(segs[i + 1].start).getTime() : new Date(s.end).getTime();
        const left = pos(start);
        const width = Math.max(pos(next) - left, 0.6);
        const style = BAND_STYLE[s.band];
        return (
          <div
            key={`${s.start}-${i}`}
            className={`absolute top-1 bottom-1 rounded-sm ${style?.bar ?? 'bg-muted-foreground'}`}
            // Positions are data-driven percentages; Tailwind cannot express them statically.
            style={{ left: `${left}%`, width: `${width}%` }}
            title={`${style?.label ?? s.band}: ${new Date(start).toLocaleString()} → ${new Date(next).toLocaleString()} (${s.samples} samples)`}
          />
        );
      })}
      {segs.slice(1).map((s) => (
        <div
          key={`tick-${s.start}`}
          className="absolute top-0 bottom-0 w-0.5 bg-foreground/80"
          style={{ left: `${pos(new Date(s.start).getTime())}%` }}
          title={`Band change at ${new Date(s.start).toLocaleTimeString()}`}
        />
      ))}
      {/* Live band since the last stored sample — newer than history. */}
      {BAND_STYLE[liveBand] && (
        <div
          className={`absolute top-2 bottom-2 rounded-sm opacity-60 ${BAND_STYLE[liveBand].bar}`}
          style={{ left: `${lastEnd ? pos(lastEnd) : 99}%`, right: 0 }}
          title={`Live: ${BAND_STYLE[liveBand].label} now`}
        />
      )}
    </div>
  );
}
