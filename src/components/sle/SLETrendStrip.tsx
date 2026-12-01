/**
 * SLE Trend Strip — compact time-series chart for the drill-down panel.
 * Answers the question the honeycomb can't: is this metric getting better or
 * worse across the selected window? Data is the metric's merged series (live
 * calculation + persisted history), so it survives reloads and redeploys.
 *
 * Drag across the chart to inspect a window: it is shaded and summarized
 * (client-weighted score, worst point, clients hit, time per status band).
 */
import { useState } from 'react';
import { X } from 'lucide-react';

import {
  ResponsiveContainer,
  AreaChart,
  Area,
  XAxis,
  YAxis,
  Tooltip,
  ReferenceLine,
  ReferenceArea,
} from 'recharts';
import { summarizeWindow, formatSpan } from './sleWindow';
import type { SLEWindowSummary } from './sleWindow';
import { SLE_STATUS_COLORS } from '../../types/sle';
import type { SLEMetric } from '../../types/sle';

interface SLETrendStripProps {
  sle: SLEMetric;
  /** Called with the summary of the highlighted window, or null when cleared. */
  onWindowChange?: (summary: SLEWindowSummary | null) => void;
}

const DAY_MS = 86_400_000;

function formatTick(ts: number, multiDay: boolean): string {
  const d = new Date(ts);
  return multiDay
    ? d.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
    : d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

function formatInstant(ts: number): string {
  return new Date(ts).toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

/** Recharts 3 reports the hovered index as a string (or null). */
function indexOf(state: unknown): number | null {
  const raw = (state as { activeTooltipIndex?: string | number | null } | null)?.activeTooltipIndex;
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

/**
 * Change across the series in percentage points, or null when unknowable.
 * Only history-backed series qualify — the local buffer's series are not
 * percentages (Mbps, seconds, severity scores) and would produce nonsense.
 */
export function seriesDelta(sle: SLEMetric): number | null {
  if (!sle.historyBacked) return null;
  const points = sle.timeSeries ?? [];
  if (points.length < 2) return null;
  return points[points.length - 1].successRate - points[0].successRate;
}

interface TrendTooltipProps {
  active?: boolean;
  payload?: Array<{
    payload: { timestamp: number; successRate: number; affectedClients: number };
  }>;
}

function TrendTooltip({ active, payload }: TrendTooltipProps) {
  if (!active || !payload?.length) return null;
  const point = payload[0].payload;
  return (
    <div className="rounded-md border border-border bg-popover px-2.5 py-1.5 text-xs text-popover-foreground shadow-lg">
      <div className="font-medium">{formatInstant(point.timestamp)}</div>
      <div>{point.successRate.toFixed(1)}%</div>
      {point.affectedClients > 0 && (
        <div className="text-muted-foreground">{point.affectedClients} affected</div>
      )}
    </div>
  );
}

export function SLETrendStrip({ sle, onWindowChange }: SLETrendStripProps) {
  const points = sle.timeSeries ?? [];
  const [anchor, setAnchor] = useState<number | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const [range, setRange] = useState<[number, number] | null>(null);

  if (!sle.historyBacked || points.length < 2) return null;

  const summary = range ? summarizeWindow(points, range[0], range[1]) : null;
  const dragging = anchor !== null;
  const shade: [number, number] | null = dragging
    ? hover !== null
      ? [anchor, hover]
      : null
    : summary
      ? range
      : null;

  const finish = (end: number | null) => {
    if (anchor === null) return;
    const next = end !== null ? summarizeWindow(points, anchor, end) : null;
    setAnchor(null);
    setHover(null);
    // A click without a drag clears an existing selection rather than making
    // a one-sample "window".
    setRange(next ? [anchor, end as number] : null);
    onWindowChange?.(next);
  };
  const clear = () => {
    setRange(null);
    onWindowChange?.(null);
  };

  const color = SLE_STATUS_COLORS[sle.status].hex;
  const min = Math.min(...points.map((p) => p.successRate));
  // A trend pinned at 100% is real information — keep the domain honest but
  // give a flat series a little headroom so the line isn't glued to the frame.
  const domainMin = Math.max(0, Math.floor(min - 5));
  const delta = summary ? summary.delta : seriesDelta(sle);
  const multiDay = points[points.length - 1].timestamp - points[0].timestamp > 1.5 * DAY_MS;

  return (
    <div className="px-2">
      <div className="flex items-center justify-between px-3 pb-1">
        <span className="text-[10px] font-bold uppercase tracking-[0.25em] text-muted-foreground">
          Trend
        </span>
        {delta !== null && Math.abs(delta) >= 0.1 && (
          <span
            className="text-xs font-semibold"
            style={{ color: delta >= 0 ? 'var(--status-success)' : 'var(--status-error)' }}
          >
            {delta >= 0 ? '▲' : '▼'} {Math.abs(delta).toFixed(1)} pts{' '}
            {summary ? 'over the selection' : 'over this window'}
          </span>
        )}
      </div>
      <div
        className="h-28 w-full cursor-crosshair select-none"
        title={summary ? undefined : 'Drag across the trend to inspect a time window'}
      >
        <ResponsiveContainer width="100%" height="100%">
          <AreaChart
            data={points}
            margin={{ top: 4, right: 8, bottom: 0, left: 0 }}
            onMouseDown={(state) => {
              const i = indexOf(state);
              if (i === null) return;
              setAnchor(i);
              setHover(i);
            }}
            onMouseMove={(state) => {
              if (anchor === null) return;
              const i = indexOf(state);
              if (i !== null) setHover(i);
            }}
            onMouseUp={(state) => finish(indexOf(state) ?? hover)}
            onMouseLeave={() => {
              if (dragging) finish(hover);
            }}
          >
            <defs>
              <linearGradient id={`trend-${sle.id}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={color} stopOpacity={0.35} />
                <stop offset="100%" stopColor={color} stopOpacity={0.02} />
              </linearGradient>
            </defs>
            <XAxis
              dataKey="timestamp"
              type="number"
              scale="time"
              domain={['dataMin', 'dataMax']}
              tickFormatter={(v: number) => formatTick(v, multiDay)}
              tick={{ fill: 'var(--muted-foreground)', fontSize: 10 }}
              axisLine={false}
              tickLine={false}
              minTickGap={48}
            />
            <YAxis
              domain={[domainMin, 100]}
              width={34}
              tick={{ fill: 'var(--muted-foreground)', fontSize: 10 }}
              tickFormatter={(v: number) => `${v}%`}
              axisLine={false}
              tickLine={false}
            />
            <Tooltip content={<TrendTooltip />} />
            <ReferenceLine y={100} stroke="var(--border)" strokeDasharray="2 4" />
            {shade && shade[0] !== shade[1] && (
              <ReferenceArea
                x1={points[Math.min(...shade)].timestamp}
                x2={points[Math.max(...shade)].timestamp}
                fill="var(--primary)"
                fillOpacity={0.18}
                stroke="var(--primary)"
                strokeOpacity={0.6}
              />
            )}
            <Area
              type="monotone"
              dataKey="successRate"
              stroke={color}
              strokeWidth={2}
              fill={`url(#trend-${sle.id})`}
              isAnimationActive={false}
              dot={false}
            />
          </AreaChart>
        </ResponsiveContainer>
      </div>
      {summary ? (
        <WindowSummary summary={summary} onClear={clear} />
      ) : (
        <p className="px-3 pt-1 text-[11px] text-muted-foreground">
          Drag across the trend to inspect a time window.
        </p>
      )}
    </div>
  );
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="min-w-0">
      <div className="text-[10px] uppercase tracking-wider text-muted-foreground">{label}</div>
      <div className="text-sm font-semibold text-foreground">{value}</div>
      {sub && <div className="truncate text-[11px] text-muted-foreground">{sub}</div>}
    </div>
  );
}

function WindowSummary({ summary, onClear }: { summary: SLEWindowSummary; onClear: () => void }) {
  const { statusShare: share } = summary;
  return (
    <div className="mx-3 mt-2 rounded-lg border border-border bg-background/60 p-3">
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-foreground">
          {formatInstant(summary.startTs)} – {formatInstant(summary.endTs)}
          <span className="text-muted-foreground">
            {' '}
            · {formatSpan(summary.endTs - summary.startTs)} · {summary.sampleCount} samples
          </span>
        </span>
        <button
          type="button"
          onClick={onClear}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
          aria-label="Clear time selection"
        >
          <X className="h-3 w-3" /> Clear
        </button>
      </div>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat
          label="Score"
          value={`${summary.successRate.toFixed(1)}%`}
          sub={`best ${summary.best.successRate.toFixed(1)}%`}
        />
        <Stat
          label="Worst"
          value={`${summary.worst.successRate.toFixed(1)}%`}
          sub={formatInstant(summary.worst.timestamp)}
        />
        <Stat
          label="Clients hit"
          value={`${summary.peakAffected} peak`}
          sub={`${summary.affectedClientSamples} client-samples`}
        />
        <Stat
          label="Time in band"
          value={`${share.good.toFixed(0)}% good`}
          sub={`${share.warn.toFixed(0)}% warn · ${share.poor.toFixed(0)}% poor`}
        />
      </div>
    </div>
  );
}
