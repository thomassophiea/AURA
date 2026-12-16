import { useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { RefreshCw, Radio, FileDown, ArrowLeft } from 'lucide-react';
import { SixGhzBandLane, BAND_STYLE } from './SixGhzBandLane';
import { Button } from './ui/button';
import { Badge } from './ui/badge';
import { MetricCard } from './ui/MetricCard';
import type { Station } from '../services/api';
import {
  buildRows,
  loadBandHistory,
  loadSixGhzNetworks,
  type SixGhzNetwork,
  type StabilityRow,
  type StabilityVerdict,
  type BandHistory,
} from '../services/sixGhzBandStability';

interface SixGhzBandStabilityProps {
  stations: Station[];
}

const VERDICT_LABEL: Record<StabilityVerdict, string> = {
  bouncing: 'Bouncing',
  returned: 'Left & returned',
  dropped_from_6ghz: 'Dropped off 6 GHz',
  moved_to_6ghz: 'Moved to 6 GHz',
  steady_6ghz: 'Steady on 6 GHz',
  never_on_6ghz: 'Not seen on 6 GHz',
  no_history: 'No history yet',
};

const VERDICT_VARIANT: Record<StabilityVerdict, 'destructive' | 'secondary' | 'default' | 'outline'> = {
  bouncing: 'destructive',
  returned: 'secondary',
  dropped_from_6ghz: 'secondary',
  moved_to_6ghz: 'default',
  steady_6ghz: 'default',
  never_on_6ghz: 'outline',
  no_history: 'outline',
};

const CAP_LABEL = {
  confirmed: '6 GHz confirmed',
  wifi6_7: 'Wi-Fi 6/7 (6E unconfirmed)',
  not_capable: 'Not 6 GHz capable',
};

const HOURS = [1, 3, 24, 72];

function pct(h: BandHistory | null, band: string): string {
  if (!h) return '—';
  const total = Object.values(h.timeOnBandMs).reduce((a, b) => a + b, 0);
  if (!total) return '—';
  return `${Math.round(((h.timeOnBandMs[band] ?? 0) / total) * 100)}%`;
}

function exportCsv(rows: StabilityRow[], hours: number) {
  const head = ['Hostname', 'MAC', 'Network', 'AP', 'Band now', 'Protocol', 'Capability', 'Verdict',
    'Band changes', 'Left 6 GHz', 'Joined 6 GHz', '% on 6 GHz', 'Samples'];
  const lines = rows.map((r) => [r.hostName, r.mac, r.network, r.apName, r.liveBand, r.protocol,
    CAP_LABEL[r.capability], VERDICT_LABEL[r.verdict], r.history?.bandChanges ?? '',
    r.history?.leftSix ?? '', r.history?.joinedSix ?? '', pct(r.history, '6GHz'),
    r.history?.sampleCount ?? ''].map((v) => {
      // Hostnames are client-controlled: neutralise spreadsheet formulas.
      const t = String(v);
      const safe = /^[=+\-@\t\r]/.test(t) ? `'${t}` : t;
      return `"${safe.replace(/"/g, '""')}"`;
    }).join(','));
  const blob = new Blob([[head.join(','), ...lines].join('\n')], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `6ghz-band-stability-${hours}h-${new Date().toISOString().slice(0, 16)}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
}

/** KPI tile + click-through report. Replaces the Disconnected tile on Clients. */
export function SixGhzBandStability({ stations }: SixGhzBandStabilityProps) {
  const [open, setOpen] = useState(false);
  const [hours, setHours] = useState(24);
  const [nets, setNets] = useState<SixGhzNetwork[] | null>(null);
  const [history, setHistory] = useState<Record<string, BandHistory>>({});
  const [historyNote, setHistoryNote] = useState<string>('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const n = await loadSixGhzNetworks();
      setNets(n);
      const scoped = buildRows(stations, n, {});
      const res = await loadBandHistory(scoped.map((r) => r.mac), hours);
      setHistory(res.clients ?? {});
      setHistoryNote(res.collected ? '' : res.reason || 'Client history is not being collected.');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
    // Stations are read at call time; reloading on every poll would re-query history.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hours, stations.length]);

  useEffect(() => {
    load();
  }, [load]);

  const rows = useMemo(() => (nets ? buildRows(stations, nets, history) : []), [stations, nets, history]);
  const capable = rows.filter((r) => r.capability !== 'not_capable');
  const onSixNow = rows.filter((r) => r.liveBand === '6GHz').length;
  const bouncing = rows.filter((r) => r.verdict === 'bouncing').length;
  const [windowEnd, setWindowEnd] = useState(() => Date.now());
  useEffect(() => setWindowEnd(Date.now()), [history, hours]);
  const windowStart = windowEnd - hours * 3600 * 1000;

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  const unstable = rows.filter((r) => ['returned', 'dropped_from_6ghz'].includes(r.verdict)).length;

  return (
    <>
      <MetricCard
        title="6 GHz Clients"
        value={nets === null && loading ? '…' : capable.length}
        subtitle={
          nets && nets.length === 0
            ? 'No 6 GHz-enabled networks'
            : `${onSixNow} on 6 GHz · ${bouncing} bouncing`
        }
        icon={Radio}
        tone={bouncing > 0 ? 'warning' : 'info'}
        toneValue={bouncing > 0}
        onClick={() => setOpen(true)}
      />
      {open &&
        createPortal(
          <div className="fixed inset-0 z-50 bg-background">
            <div className="flex h-full flex-col">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b bg-background px-6 py-4">
                <div className="flex items-center gap-3">
                  <Button variant="ghost" size="sm" onClick={() => setOpen(false)} className="mr-2">
                    <ArrowLeft className="mr-2 h-4 w-4" />
                    Back
                  </Button>
                  <Radio className="h-6 w-6 text-primary" />
                  <div>
                    <h1 className="text-2xl font-bold">6 GHz Band Stability Report</h1>
                    <p className="text-sm text-muted-foreground">
                      Clients on 6 GHz-enabled networks: who can use 6 GHz, and whether they hold it
                      or bounce between 6 GHz and 2.4/5 GHz
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-1">
                  {HOURS.map((h) => (
                    <Button key={h} size="sm" variant={h === hours ? 'default' : 'outline'} className="h-8"
                      onClick={() => setHours(h)}>{h}h</Button>
                  ))}
                  <Button size="sm" variant="outline" className="h-8" onClick={load} disabled={loading}
                    aria-label="Refresh">
                    <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
                  </Button>
                  <Button size="sm" variant="outline" className="h-8" onClick={() => exportCsv(rows, hours)}
                    disabled={!rows.length}>
                    <FileDown className="mr-1 h-3.5 w-3.5" />CSV
                  </Button>
                </div>
              </div>

              <div className="flex-1 space-y-4 overflow-auto px-6 py-4">
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <span className="text-muted-foreground">Networks analysed:</span>
                  {nets?.length ? (
                    nets.map((n) => <Badge key={n.id} variant="outline">{n.name}</Badge>)
                  ) : (
                    <span>{loading ? 'loading…' : 'none — no WLAN is bound to a 6 GHz radio'}</span>
                  )}
                  <div className="ml-auto flex items-center gap-3 text-xs text-muted-foreground">
                    {Object.entries(BAND_STYLE).map(([k, v]) => (
                      <span key={k} className="flex items-center gap-1">
                        <span className={`inline-block h-2.5 w-4 rounded-sm ${v.bar}`} />{v.label}
                      </span>
                    ))}
                    <span className="flex items-center gap-1">
                      <span className="inline-block h-3 w-0.5 bg-foreground/80" />band change
                    </span>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
                  <MetricCard title="On 6 GHz networks" value={rows.length} />
                  <MetricCard title="6 GHz capable" value={capable.length}
                    subtitle={`${rows.filter((r) => r.capability === 'confirmed').length} confirmed on 6 GHz`} />
                  <MetricCard title="On 6 GHz now" value={onSixNow} tone="healthy" toneValue={onSixNow > 0} />
                  <MetricCard title="Bouncing" value={bouncing} tone="critical" toneValue={bouncing > 0}
                    subtitle="3+ moves in/out of 6 GHz" />
                  <MetricCard title="Left 6 GHz" value={unstable} tone="warning" toneValue={unstable > 0}
                    subtitle="dropped, or left and returned" />
                </div>

                {error && <p className="text-sm text-[color:var(--status-error)]">{error}</p>}
                {historyNote && <p className="text-sm text-muted-foreground">{historyNote}</p>}

                <div className="rounded-md border">
                  <div className="grid grid-cols-[minmax(220px,1.2fr)_minmax(150px,0.8fr)_minmax(320px,3fr)_120px] gap-3 border-b bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                    <span>Client</span>
                    <span>Band now · capability</span>
                    <span className="flex justify-between">
                      <span>{new Date(windowStart).toLocaleString()}</span>
                      <span>Band over the last {hours}h</span>
                      <span>now</span>
                    </span>
                    <span>Verdict</span>
                  </div>
                  {rows.map((r) => (
                    <div key={r.mac}
                      className="grid grid-cols-[minmax(220px,1.2fr)_minmax(150px,0.8fr)_minmax(320px,3fr)_120px] items-center gap-3 border-b px-3 py-3 text-sm last:border-b-0">
                      <div className="min-w-0">
                        <div className="truncate font-medium">{r.hostName || r.mac}</div>
                        <div className="truncate text-xs text-muted-foreground">
                          {r.mac} · {r.network} · {r.apName}
                        </div>
                      </div>
                      <div className="text-xs">
                        <div className="text-sm font-medium">{BAND_STYLE[r.liveBand]?.label ?? r.liveBand} <span className="text-muted-foreground">{r.protocol}</span></div>
                        <div className="text-muted-foreground">{CAP_LABEL[r.capability]}</div>
                      </div>
                      <div>
                        <SixGhzBandLane history={r.history} liveBand={r.liveBand}
                          windowStart={windowStart} windowEnd={windowEnd} />
                        <div className="mt-1 flex justify-between text-xs text-muted-foreground">
                          <span>
                            {r.history?.bandChanges ?? 0} band changes · 6/5/2.4 GHz {pct(r.history, '6GHz')} / {pct(r.history, '5GHz')} / {pct(r.history, '2.4GHz')}
                          </span>
                          <span>
                            {r.history?.transitions?.slice(-2).map((t) =>
                              `${new Date(t.at).toLocaleTimeString()} ${t.from}→${t.to}`).join(' · ') ||
                              (r.history?.sampleCount ? 'no band changes' : 'awaiting samples')}
                          </span>
                        </div>
                      </div>
                      <div><Badge variant={VERDICT_VARIANT[r.verdict]}>{VERDICT_LABEL[r.verdict]}</Badge></div>
                    </div>
                  ))}
                  {!rows.length && !loading && (
                    <div className="p-8 text-center text-muted-foreground">
                      No clients are connected to a 6 GHz-enabled network right now.
                    </div>
                  )}
                </div>

                <p className="text-xs text-muted-foreground">
                  Band history comes from AURA&apos;s stored client samples (about every 5 minutes), so a
                  move to another band and back between two samples is not visible. Grey means not
                  observed. &quot;Wi-Fi 6/7 (6E unconfirmed)&quot; means the client speaks 802.11ax/be but
                  has not yet been seen on 6 GHz; Wi-Fi 6 without 6E cannot use 6 GHz.
                </p>
              </div>
            </div>
          </div>,
          document.body
        )}
    </>
  );
}
