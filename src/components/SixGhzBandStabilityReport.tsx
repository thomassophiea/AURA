import { useCallback, useEffect, useMemo, useState } from 'react';
import { RefreshCw, Radio, FileDown } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from './ui/dialog';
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
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-6xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>6 GHz Band Stability Report</DialogTitle>
            <DialogDescription>
              Clients on 6 GHz-enabled networks: who can use 6 GHz, and whether they hold it or
              bounce between 6 GHz and 2.4/5 GHz.
            </DialogDescription>
          </DialogHeader>

          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-muted-foreground">Networks analysed:</span>
            {nets?.length ? (
              nets.map((n) => <Badge key={n.id} variant="outline">{n.name}</Badge>)
            ) : (
              <span>{loading ? 'loading…' : 'none — no WLAN is bound to a 6 GHz radio'}</span>
            )}
            <div className="ml-auto flex items-center gap-1">
              {HOURS.map((h) => (
                <Button key={h} size="sm" variant={h === hours ? 'default' : 'outline'} className="h-7"
                  onClick={() => setHours(h)}>{h}h</Button>
              ))}
              <Button size="sm" variant="outline" className="h-7" onClick={load} disabled={loading}>
                <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              </Button>
              <Button size="sm" variant="outline" className="h-7" onClick={() => exportCsv(rows, hours)}
                disabled={!rows.length}>
                <FileDown className="mr-1 h-3.5 w-3.5" />CSV
              </Button>
            </div>
          </div>

          <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
            <MetricCard title="On 6 GHz networks" value={rows.length} />
            <MetricCard title="6 GHz capable" value={capable.length}
              subtitle={`${rows.filter((r) => r.capability === 'confirmed').length} confirmed on 6 GHz`} />
            <MetricCard title="On 6 GHz now" value={onSixNow} tone="healthy" toneValue={onSixNow > 0} />
            <MetricCard title="Bouncing" value={bouncing} tone="critical" toneValue={bouncing > 0}
              subtitle="≥3 moves in/out of 6 GHz" />
            <MetricCard title="Left 6 GHz" value={unstable} tone="warning" toneValue={unstable > 0}
              subtitle="dropped or left & returned" />
          </div>

          {error && <p className="text-sm text-[color:var(--status-error)]">{error}</p>}
          {historyNote && <p className="text-sm text-muted-foreground">{historyNote}</p>}

          <div className="overflow-x-auto rounded-md border">
            <table className="w-full text-sm">
              <thead className="bg-muted/40 text-left text-xs text-muted-foreground">
                <tr>
                  <th className="p-2">Client</th><th className="p-2">Network</th>
                  <th className="p-2">Band now</th><th className="p-2">Capability</th>
                  <th className="p-2">Verdict</th><th className="p-2 text-right">Band changes</th>
                  <th className="p-2 text-right">Time 6 / 5 / 2.4</th><th className="p-2">Last moves</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.mac} className="border-t align-top">
                    <td className="p-2">
                      <div className="font-medium">{r.hostName || r.mac}</div>
                      <div className="text-xs text-muted-foreground">{r.mac} · {r.apName}</div>
                    </td>
                    <td className="p-2">{r.network}</td>
                    <td className="p-2">{r.liveBand}<div className="text-xs text-muted-foreground">{r.protocol}</div></td>
                    <td className="p-2">{CAP_LABEL[r.capability]}</td>
                    <td className="p-2"><Badge variant={VERDICT_VARIANT[r.verdict]}>{VERDICT_LABEL[r.verdict]}</Badge></td>
                    <td className="p-2 text-right tabular-nums">{r.history?.bandChanges ?? '—'}</td>
                    <td className="p-2 text-right tabular-nums">
                      {pct(r.history, '6GHz')} / {pct(r.history, '5GHz')} / {pct(r.history, '2.4GHz')}
                    </td>
                    <td className="p-2 text-xs text-muted-foreground">
                      {r.history?.transitions?.slice(-3).map((t) => (
                        <div key={t.at}>{new Date(t.at).toLocaleTimeString()} {t.from}→{t.to}</div>
                      )) ?? null}
                      {!r.history?.transitions?.length && (r.history?.sampleCount ? 'none' : 'awaiting samples')}
                    </td>
                  </tr>
                ))}
                {!rows.length && !loading && (
                  <tr><td colSpan={8} className="p-6 text-center text-muted-foreground">
                    No clients are connected to a 6 GHz-enabled network right now.
                  </td></tr>
                )}
              </tbody>
            </table>
          </div>
          <p className="text-xs text-muted-foreground">
            Band history comes from AURA's stored client samples, so its resolution is the collector
            cadence: a move to another band and back between two collections is not visible.
            "Wi-Fi 6/7 (6E unconfirmed)" means the client speaks 802.11ax/be but has not yet been seen on
            6 GHz. Wi-Fi 6 without 6E cannot use 6 GHz.
          </p>
        </DialogContent>
      </Dialog>
    </>
  );
}
