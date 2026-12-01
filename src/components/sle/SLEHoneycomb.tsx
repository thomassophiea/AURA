/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * SLE Honeycomb - Hex grid visualization
 * Each hexagon = one SLE metric. Fill level (bottom-up) = success rate.
 * Click to expand Sankey drill-down.
 */

import { useState, useRef, useEffect } from 'react';
import { SLESankeyFlow } from './SLESankeyFlow';
import { SLETrendStrip, seriesDelta } from './SLETrendStrip';
import { SLERootCausePanel } from './SLERootCausePanel';
import { buildRootCause } from './sleRootCause';
import { SLE_STATUS_COLORS, SLE_NODATA_COLOR, getSLEStatus } from '../../types/sle';
import type { SLEMetric, SLERootCause } from '../../types/sle';

interface SLEHoneycombProps {
  sles: SLEMetric[];
  stations: any[];
  aps: any[];
  onClientClick?: (mac: string) => void;
  /** Override the root-cause builder (e.g. the XIQ-aware one). Defaults to the OS-ONE builder. */
  rootCauseBuilder?: typeof buildRootCause;
}

/** Generate pointy-top hexagon vertex string */
function hexPoints(hcx: number, hcy: number, r: number): string {
  return Array.from({ length: 6 }, (_, i) => {
    const angle = (Math.PI / 180) * (60 * i - 30);
    return `${hcx + r * Math.cos(angle)},${hcy + r * Math.sin(angle)}`;
  }).join(' ');
}

const STATUS_DETAIL_BG: Record<string, string> = {
  good: 'rgba(22, 101, 52, 0.7)',
  warn: 'rgba(133, 77, 14, 0.7)',
  poor: 'rgba(153, 27, 27, 0.7)',
};
const STATUS_NODE_BORDER: Record<string, string> = {
  good: 'rgba(34, 197, 94, 0.6)',
  warn: 'rgba(245, 158, 11, 0.6)',
  poor: 'rgba(239, 68, 68, 0.6)',
};

export function SLEHoneycomb({
  sles,
  stations,
  aps,
  onClientClick,
  rootCauseBuilder = buildRootCause,
}: SLEHoneycombProps) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [rootCause, setRootCause] = useState<SLERootCause | null>(null);
  // Highlighted trend window, tagged with the metric it belongs to so switching
  // hexes never carries a stale selection across.
  const [trendWindowFor, setTrendWindowFor] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const detailRef = useRef<HTMLDivElement>(null);
  const [containerW, setContainerW] = useState(800);

  // The drill-down renders below the honeycomb, usually below the fold — bring
  // it into view when a hexagon is selected, or the click appears to do nothing.
  useEffect(() => {
    if (!selectedId) return;
    const t = window.setTimeout(() => {
      detailRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }, 50);
    return () => window.clearTimeout(t);
  }, [selectedId]);

  const selected = sles.find((s) => s.id === selectedId) || null;
  // Overall reflects only metrics that actually have data — empty metrics
  // (no clients/APs) are excluded rather than counted as a perfect 100%.
  const measured = sles.filter((s) => s.hasData !== false);
  const overallScore =
    measured.length > 0 ? measured.reduce((sum, s) => sum + s.successRate, 0) / measured.length : 0;
  const overallStatus = getSLEStatus(overallScore);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const obs = new ResizeObserver((entries) => setContainerW(entries[0].contentRect.width));
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  const hexR = Math.max(52, Math.min(80, containerW * 0.09));
  const hexW = Math.sqrt(3) * hexR;
  const hexH = 2 * hexR;
  const rowGap = hexH * 0.75;

  const n = sles.length;
  const row0Count = Math.ceil(n / 2);
  const row1Count = Math.floor(n / 2);

  const svgW = Math.max(containerW, row0Count * hexW + hexW + 40);
  const row0Y = hexR + 20;
  const row1Y = row0Y + rowGap;
  const svgH = row1Y + hexR + 40;

  const row0StartX = (svgW - (row0Count - 1) * hexW) / 2;
  const row1StartX = (svgW - (row1Count - 1) * hexW) / 2;

  const hexPositions = sles.map((sle, i) => {
    if (i < row0Count) {
      return { sle, hcx: row0StartX + i * hexW, hcy: row0Y };
    } else {
      const j = i - row0Count;
      return { sle, hcx: row1StartX + j * hexW, hcy: row1Y };
    }
  });

  return (
    <>
      <div ref={containerRef} className="w-full">
        <svg
          width={containerW}
          height={svgH}
          viewBox={`0 0 ${svgW} ${svgH}`}
          className="w-full overflow-visible"
          role="group"
          aria-label="Service level metrics honeycomb — select a metric for its breakdown"
        >
          <defs>
            {sles.map((sle) => {
              const color = SLE_STATUS_COLORS[sle.status].hex;
              return (
                <filter
                  key={`hcGlow-${sle.id}`}
                  id={`hcGlow-${sle.id}`}
                  x="-50%"
                  y="-50%"
                  width="200%"
                  height="200%"
                >
                  <feGaussianBlur stdDeviation="5" result="blur" />
                  <feFlood floodColor={color} floodOpacity="0.5" result="c" />
                  <feComposite in="c" in2="blur" operator="in" result="g" />
                  <feMerge>
                    <feMergeNode in="g" />
                    <feMergeNode in="SourceGraphic" />
                  </feMerge>
                </filter>
              );
            })}
            {hexPositions.map(({ sle, hcx, hcy }) => {
              const fillH = sle.hasData === false ? 0 : hexH * (sle.successRate / 100);
              const clipY = hcy + hexR - fillH;
              return (
                <clipPath key={`hcClip-${sle.id}`} id={`hcClip-${sle.id}`}>
                  <rect x={hcx - hexW / 2 - 2} y={clipY} width={hexW + 4} height={fillH + 4} />
                </clipPath>
              );
            })}
          </defs>

          {hexPositions.map(({ sle, hcx, hcy }) => {
            const isSelected = sle.id === selectedId;
            const isHovered = sle.id === hoveredId;
            const noData = sle.hasData === false;
            const color = noData ? SLE_NODATA_COLOR.hex : SLE_STATUS_COLORS[sle.status].hex;
            const pts = hexPoints(hcx, hcy, hexR - 2);
            const active = isSelected || isHovered;

            return (
              <g
                key={sle.id}
                role="button"
                tabIndex={0}
                aria-label={`${sle.name}: ${
                  noData ? 'no data' : `${sle.successRate.toFixed(1)}%`
                } — show breakdown`}
                aria-pressed={isSelected}
                className="cursor-pointer focus:outline-none"
                onClick={() => setSelectedId(isSelected ? null : sle.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    setSelectedId(isSelected ? null : sle.id);
                  }
                }}
                onFocus={() => setHoveredId(sle.id)}
                onBlur={() => setHoveredId(null)}
                onMouseEnter={() => setHoveredId(sle.id)}
                onMouseLeave={() => setHoveredId(null)}
              >
                {/* Background hex — theme token, so light mode gets a light
                    surface instead of a hardcoded near-black slab. */}
                <polygon
                  points={pts}
                  fill="var(--card)"
                  stroke={color}
                  strokeWidth={active ? 2.5 : 1.5}
                  strokeOpacity={active ? 0.9 : 0.45}
                  filter={active ? `url(#hcGlow-${sle.id})` : undefined}
                />
                {/* Colored fill rising from bottom */}
                <polygon
                  points={pts}
                  fill={color}
                  fillOpacity={0.22}
                  clipPath={`url(#hcClip-${sle.id})`}
                />
                {/* Name */}
                <text
                  x={hcx}
                  y={hcy - hexR * 0.2}
                  textAnchor="middle"
                  dominantBaseline="middle"
                  fontSize={Math.max(8, hexR * 0.155)}
                  fontWeight="600"
                  fill="var(--foreground)"
                  opacity={0.75}
                >
                  {sle.name}
                </text>
                {/* Score (or No data) */}
                <text
                  x={hcx}
                  y={hcy + hexR * 0.22}
                  textAnchor="middle"
                  dominantBaseline="middle"
                  fontSize={noData ? Math.max(9, hexR * 0.18) : Math.max(14, hexR * 0.33)}
                  fontWeight="bold"
                  fill={color}
                >
                  {noData ? 'No data' : `${sle.successRate.toFixed(1)}%`}
                </text>
                {/* Window delta — is this metric moving, and which way */}
                {!noData &&
                  (() => {
                    const delta = seriesDelta(sle);
                    if (delta === null || Math.abs(delta) < 0.1) return null;
                    return (
                      <text
                        x={hcx}
                        y={hcy + hexR * 0.52}
                        textAnchor="middle"
                        dominantBaseline="middle"
                        fontSize={Math.max(8, hexR * 0.14)}
                        fontWeight="600"
                        fill={delta >= 0 ? 'var(--status-success)' : 'var(--status-error)'}
                      >
                        {delta >= 0 ? '▲' : '▼'} {Math.abs(delta).toFixed(1)}
                      </text>
                    );
                  })()}
              </g>
            );
          })}

          <text
            x={svgW / 2}
            y={svgH - 12}
            textAnchor="middle"
            fontSize={11}
            fill="var(--muted-foreground)"
          >
            Overall: {overallScore.toFixed(1)}% — {overallStatus.toUpperCase()}
          </text>
        </svg>
      </div>

      {selected && (
        <div
          ref={detailRef}
          className="rounded-xl overflow-hidden transition-all duration-300"
          style={{
            background: STATUS_DETAIL_BG[selected.status],
            border: `1px solid ${STATUS_NODE_BORDER[selected.status]}`,
          }}
        >
          <div className="flex items-center gap-2.5 px-5 pt-4 pb-2">
            <div>
              <h3 className="text-sm font-bold uppercase tracking-widest text-white">
                {selected.name}
              </h3>
              <p className="text-xs text-white/60">{selected.description}</p>
            </div>
            <span
              className="ml-auto text-xl font-bold"
              style={{ color: SLE_STATUS_COLORS[selected.status].hex }}
            >
              {selected.successRate.toFixed(1)}%
            </span>
          </div>
          <SLETrendStrip
            key={selected.id}
            sle={selected}
            onWindowChange={(w) => setTrendWindowFor(w ? selected.id : null)}
          />
          {trendWindowFor === selected.id && (
            <p className="px-5 pt-3 text-[11px] text-white/60">
              Clients, outcome and root cause below show the current state — stored history keeps
              only per-sample counts, not which clients were affected.
            </p>
          )}
          <div className="px-3 pb-4">
            <SLESankeyFlow
              sle={selected}
              onClassifierClick={(c) => setRootCause(rootCauseBuilder(c, selected, stations, aps))}
            />
          </div>
        </div>
      )}

      <SLERootCausePanel
        open={rootCause !== null}
        onClose={() => setRootCause(null)}
        rootCause={rootCause}
        onClientClick={onClientClick}
      />
    </>
  );
}
