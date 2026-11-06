/**
 * SLE Dashboard - Service Level Expectations page
 * Shows wireless SLE blocks with success rates, timelines, and classifier drill-down
 */

/* eslint-disable @typescript-eslint/no-explicit-any */
import { useState, useEffect, useCallback, useRef } from 'react';
import { apiService } from '../../services/api';
import { whenAutoRefresh, onReturnAfterHidden } from '../../lib/autoRefresh';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '../ui/tabs';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { Input } from '../ui/input';
import { Label } from '../ui/label';
import { Slider } from '../ui/slider';
import {
  RefreshCw,
  Target,
  Wifi,
  ShieldCheck,
  Network,
  Hexagon,
  AlignLeft,
  Settings2,
  AlertCircle,
} from 'lucide-react';
import { useGlobalFilters } from '../../hooks/useGlobalFilters';
import { useSelectedTimeRange, advanceLiveTimeWindows } from '../../hooks/useSelectedTimeRange';
import { TimeRangeSelector } from '../TimeRangeSelector';
import { SelectedRangeLabel } from '../SelectedRangeLabel';
import { useAppContext } from '@/contexts/AppContext';
import { useDevModeUnlock } from '../../hooks/useDevModeUnlock';
import { sleDataCollectionService } from '../../services/sleDataCollection';
import { resolveSiteContext, buildXiqSiteValue } from '../../services/siteContextService';
import { getSleProvider } from '../../services/sle/sleProviderFactory';
import { mergeSleHistory, SLE_METRIC_FAMILY } from '../../services/sle/sleHistoryMerge';
import { useMonitoringHistory } from '../../hooks/useMonitoringHistory';
import { DataFreshnessBadge } from '../monitoring/DataFreshnessBadge';
import { useSourceSites } from '../../hooks/useSourceSites';
import { SourceSiteSelector } from '../SourceSiteSelector';
import { isSystemSiteKey, systemSiteLabel } from '../../services/siteCatalog';
import { buildXiqRootCause } from './xiqRootCause';
import type { SLESourceSystem } from '../../types/sleContext';
import { SLERadialMap } from './SLERadialMap';
import { SLESiteScoreboard } from './SLESiteScoreboard';
import { SLEOctopus } from './SLEOctopus';
import { SLEHoneycomb } from './SLEHoneycomb';
import { SLEWaterfall } from './SLEWaterfall';
import { SentinelInfraTab } from './SentinelInfraTab';
import type { SentinelBadgeData } from './SentinelInfraTab';
import { InfraOsOneGate } from './InfraOsOneGate';
import { getAlerts as getSentinelAlerts } from '../../services/sentinelService';
import {
  fetchSiteThresholds,
  saveSiteThresholdsRemote,
} from '../../services/sleThresholdsService';
import { SLE_STATUS_COLORS, DEFAULT_SLE_THRESHOLDS } from '../../types/sle';
import type { SLEMetric, SLEThresholds } from '../../types/sle';
import { toast } from 'sonner';

// SLE threshold configuration per metric
const SLE_THRESHOLD_CONFIG: Record<
  string,
  {
    label: string;
    description: string;
    field: keyof SLEThresholds;
    subField: string;
    unit: string;
    min: number;
    max: number;
    step: number;
    defaultValue: number;
  }
> = {
  timeToConnect: {
    label: 'Time to Connect',
    description: 'Maximum acceptable connection time',
    field: 'timeToConnect',
    subField: 'maxSeconds',
    unit: 'seconds',
    min: 1,
    max: 30,
    step: 1,
    defaultValue: DEFAULT_SLE_THRESHOLDS.timeToConnect.maxSeconds,
  },
  successfulConnects: {
    label: 'Successful Connects',
    description: 'Minimum success rate required',
    field: 'successfulConnects',
    subField: 'minSuccessRate',
    unit: '%',
    min: 50,
    max: 100,
    step: 1,
    defaultValue: DEFAULT_SLE_THRESHOLDS.successfulConnects.minSuccessRate,
  },
  coverage: {
    label: 'Coverage',
    description: 'Minimum acceptable signal strength (RSSI)',
    field: 'coverage',
    subField: 'rssiMin',
    unit: 'dBm',
    min: -90,
    max: -50,
    step: 1,
    defaultValue: DEFAULT_SLE_THRESHOLDS.coverage.rssiMin,
  },
  roaming: {
    label: 'Roaming',
    description: 'Maximum acceptable roam latency',
    field: 'roaming',
    subField: 'maxLatencyMs',
    unit: 'ms',
    min: 50,
    max: 2000,
    step: 50,
    defaultValue: DEFAULT_SLE_THRESHOLDS.roaming.maxLatencyMs,
  },
  throughput: {
    label: 'Throughput',
    description: 'Minimum acceptable data rate',
    field: 'throughput',
    subField: 'minRateBps',
    unit: 'Mbps',
    min: 1,
    max: 100,
    step: 1,
    defaultValue: DEFAULT_SLE_THRESHOLDS.throughput.minRateBps / 1_000_000,
  },
  capacity: {
    label: 'Capacity',
    description: 'Maximum channel utilization threshold',
    field: 'capacity',
    subField: 'maxChannelUtil',
    unit: '%',
    min: 50,
    max: 100,
    step: 5,
    defaultValue: DEFAULT_SLE_THRESHOLDS.capacity.maxChannelUtil,
  },
  apHealth: {
    label: 'AP Health',
    description: 'AP health is based on operational status',
    field: 'apHealth',
    subField: '',
    unit: '',
    min: 0,
    max: 100,
    step: 1,
    defaultValue: 95,
  },
};

// Map SLE IDs (snake_case) to config keys (camelCase)
const SLE_ID_TO_CONFIG_KEY: Record<string, string> = {
  time_to_connect: 'timeToConnect',
  successful_connects: 'successfulConnects',
  coverage: 'coverage',
  roaming: 'roaming',
  throughput: 'throughput',
  capacity: 'capacity',
  ap_health: 'apHealth',
};

interface SLEDashboardProps {
  onClientClick?: (mac: string) => void;
}

// Storage key for SLE thresholds per site
const getSLEStorageKey = (siteId: string) => `sle_thresholds_${siteId}`;

// Load thresholds from localStorage
const loadSiteThresholds = (siteId: string): SLEThresholds => {
  try {
    const stored = localStorage.getItem(getSLEStorageKey(siteId));
    if (stored) {
      return { ...DEFAULT_SLE_THRESHOLDS, ...JSON.parse(stored) };
    }
  } catch (e) {
    console.warn('Failed to load SLE thresholds:', e);
  }
  return { ...DEFAULT_SLE_THRESHOLDS };
};

// Save thresholds to localStorage
const saveSiteThresholds = (siteId: string, thresholds: SLEThresholds) => {
  try {
    localStorage.setItem(getSLEStorageKey(siteId), JSON.stringify(thresholds));
  } catch (e) {
    console.warn('Failed to save SLE thresholds:', e);
  }
};

export function SLEDashboard({ onClientClick }: SLEDashboardProps = {}) {
  const { filters, updateFilter } = useGlobalFilters();
  const { navigationScope, siteGroups, siteGroup } = useAppContext();

  const [wirelessSLEs, setWirelessSLEs] = useState<SLEMetric[]>([]);
  const [stations, setStations] = useState<any[]>([]);
  const [aps, setAps] = useState<any[]>([]);
  // Shared OS-ONE + XIQ site loader (cached, org-aggregating, empty-safe).
  const { sites, xiqSites } = useSourceSites();
  const [source, setSource] = useState<SLESourceSystem>('controller');
  const [warnings, setWarnings] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [lastUpdate, setLastUpdate] = useState<Date | null>(null);
  const selectedSite = filters.site || 'all';
  const setSelectedSite = (value: string) => updateFilter('site', value);

  // The window comes from the global filter, not from local state. It used to be
  // a `useState('7d')` here, which meant arriving from the dashboard silently
  // changed the range out from under the user and going back changed it again.
  // Coverage is scoped to the SLE family so a day is only flagged incomplete
  // when *SLE* collection actually gapped.
  const {
    token: timeRange,
    setToken: setTimeRange,
    range: selectedRange,
    optionGroups: timeRangeGroups,
    dayStatuses,
    retentionDays,
    neverCollected: coverageNeverCollected,
    selectedCoverage,
  } = useSelectedTimeRange({
    siteId: selectedSite !== 'all' ? selectedSite : undefined,
    metricFamily: SLE_METRIC_FAMILY,
  });
  const [activeTab, setActiveTab] = useState('wireless');
  const [viewMode, setViewMode] = useState<'radial' | 'octopus' | 'honeycomb' | 'waterfall'>(
    'honeycomb'
  );
  const devMode = useDevModeUnlock();

  // Sentinel badge state (lightweight poll for tab badge)
  const [sentinelBadge, setSentinelBadge] = useState<SentinelBadgeData>({
    alertCount: 0,
    maxSeverity: 'ok',
  });

  useEffect(() => {
    const fetchBadge = async () => {
      try {
        // Same semantics as the Infrastructure tab's own badge callback: only
        // actionable alerts (critical/warning) count, at their true severity —
        // informational notes must not paint the tab amber.
        const { alerts } = await getSentinelAlerts();
        const actionable = alerts.filter((a) => a.severity !== 'info');
        const severity: SentinelBadgeData['maxSeverity'] = actionable.some(
          (a) => a.severity === 'critical'
        )
          ? 'critical'
          : actionable.length > 0
            ? 'warning'
            : 'ok';
        setSentinelBadge({ alertCount: actionable.length, maxSeverity: severity });
      } catch {
        // Sentinel may not be running — ignore
      }
    };
    fetchBadge();
    const timer = setInterval(whenAutoRefresh(fetchBadge), 30_000);
    return () => clearInterval(timer);
  }, []);

  // Listen for sentinel navigation events from notification bell
  useEffect(() => {
    const handler = () => setActiveTab('infrastructure');
    window.addEventListener('aura:navigate-sentinel', handler);
    return () => window.removeEventListener('aura:navigate-sentinel', handler);
  }, []);

  // SLE threshold editing state
  const [thresholdDialogOpen, setThresholdDialogOpen] = useState(false);
  const [editingMetric, setEditingMetric] = useState<string | null>(null);
  const [editingValue, setEditingValue] = useState<number>(0);
  const [siteThresholds, setSiteThresholds] = useState<SLEThresholds>(() =>
    loadSiteThresholds(filters.site || 'all')
  );

  // Update thresholds when the site changes: local cache immediately (no
  // flash of defaults), then the shared server copy — thresholds define what a
  // service level means, so everyone must score against the same ones.
  useEffect(() => {
    setSiteThresholds(loadSiteThresholds(selectedSite));
    let cancelled = false;
    fetchSiteThresholds(selectedSite).then((remote) => {
      if (cancelled || !remote) return;
      const merged = { ...DEFAULT_SLE_THRESHOLDS, ...remote };
      setSiteThresholds(merged);
      saveSiteThresholds(selectedSite, merged); // refresh the local cache
    });
    return () => {
      cancelled = true;
    };
  }, [selectedSite]);

  // Handle clicking on an SLE pill to edit threshold
  const handleSLEClick = (sleId: string) => {
    const configKey = SLE_ID_TO_CONFIG_KEY[sleId] || sleId;
    const config = SLE_THRESHOLD_CONFIG[configKey];
    if (!config || configKey === 'apHealth') {
      toast.info('AP Health is based on operational status and cannot be configured');
      return;
    }

    // Get current value from thresholds
    const fieldData = siteThresholds[config.field] as Record<string, number>;
    let currentValue = fieldData?.[config.subField] ?? config.defaultValue;

    // Convert for display (e.g., throughput from bps to Mbps)
    if (config.field === 'throughput') {
      currentValue = currentValue / 1_000_000;
    }

    setEditingMetric(configKey);
    setEditingValue(currentValue);
    setThresholdDialogOpen(true);
  };

  // Save threshold changes
  const handleSaveThreshold = () => {
    if (!editingMetric) return;

    const config = SLE_THRESHOLD_CONFIG[editingMetric];
    if (!config) return;

    // Convert value if needed (e.g., Mbps to bps for throughput)
    let valueToSave = editingValue;
    if (config.field === 'throughput') {
      valueToSave = editingValue * 1_000_000;
    }

    const newThresholds: SLEThresholds = {
      ...siteThresholds,
      [config.field]: {
        ...(siteThresholds[config.field] as Record<string, number>),
        [config.subField]: valueToSave,
      },
    };

    setSiteThresholds(newThresholds);
    saveSiteThresholds(selectedSite, newThresholds);
    setThresholdDialogOpen(false);
    setEditingMetric(null);

    const siteName =
      selectedSite === 'all'
        ? 'All Sites'
        : systemSiteLabel(selectedSite) ||
          sites.find((s) => s.id === selectedSite)?.name ||
          selectedSite;

    // Share the definition with every other browser; local storage already has
    // it, so a persistence outage only means the change stays on this machine.
    saveSiteThresholdsRemote(selectedSite, newThresholds).then((shared) => {
      if (shared) toast.success(`${config.label} threshold updated for ${siteName}`);
      else
        toast.warning(
          `${config.label} threshold saved on this browser only — shared persistence unavailable`
        );
    });

    // Reload data with new thresholds
    loadData(true);
  };

  // Load data — the active site context selects the provider (controller vs XIQ).
  const loadData = useCallback(
    async (isRefresh = false) => {
      try {
        if (isRefresh) {
          setRefreshing(true);
          // A deliberate refresh must reach the controller, not replay the
          // short-lived burst cache.
          apiService.clearBurstCache();
        } else setLoading(true);

        // A system site (Staging / Default Site) has no site id the Gateway or
        // XIQ would recognise. Handing its sentinel to a provider would either
        // return nothing or, worse, quietly return the whole estate as if it
        // were this site's numbers — so short-circuit and say why.
        if (isSystemSiteKey(selectedSite)) {
          setStations([]);
          setAps([]);
          setWirelessSLEs([]);
          setWarnings([
            `Service levels are measured per Site. Devices in ${
              systemSiteLabel(selectedSite) || 'this system site'
            } are not yet assigned to a Site, so there are no service levels to report.`,
          ]);
          setLastUpdate(new Date());
          setLoading(false);
          setRefreshing(false);
          return;
        }

        const siteName =
          selectedSite !== 'all'
            ? // A system site has no entry in either loaded list, so resolve it
              // first — otherwise the fallback would surface its sentinel key.
              systemSiteLabel(selectedSite) ||
              sites.find((s) => s.id === selectedSite)?.name ||
              sites.find((s) => s.id === selectedSite)?.siteName ||
              xiqSites.find((s) => buildXiqSiteValue(s.siteGroupId, s.id) === selectedSite)?.name ||
              null
            : null;

        // selectedSite -> siteType -> dataSource -> SLE model -> metrics -> honeycombs
        const context = resolveSiteContext({
          siteGroup,
          navigationScope,
          siteGroups,
          selectedSiteId: selectedSite,
          siteName,
        });

        const provider = getSleProvider(context);
        const model = await provider.load(context, {
          timeRange,
          // Explicit bounds, so the provider never re-derives the window from the
          // token and cannot disagree with what the header says is displayed.
          range: selectedRange,
          thresholds: siteThresholds,
          siteGroups,
        });

        setSource(model.source);
        setStations(model.stations as any[]);
        setAps(model.aps as any[]);
        setWirelessSLEs(model.sles);
        setWarnings(model.warnings);
        setLastUpdate(new Date());

        if (isRefresh) toast.success('SLE data refreshed');
      } catch (error) {
        console.error('[SLE Dashboard] Error loading data:', error);
        toast.error('Failed to load SLE data');
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [selectedSite, selectedRange, siteThresholds, navigationScope, siteGroups, siteGroup, xiqSites]
  );

  // Set by a deliberate refresh that advanced the live window: the reload the
  // new window triggers below is then a refresh (burst cache bypassed, data kept
  // on screen) rather than a first load.
  const pendingRefreshRef = useRef(false);

  // Initial load, plus auto-refresh only while the window tracks the present. A
  // finished calendar day does not change, so polling it would just re-fetch the
  // same answer and churn the controller.
  useEffect(() => {
    const isRefresh = pendingRefreshRef.current;
    pendingRefreshRef.current = false;
    loadData(isRefresh);
    if (!selectedRange.isLive) return undefined;
    const interval = setInterval(
      whenAutoRefresh(() => loadData(true)),
      60000
    );
    return () => clearInterval(interval);
  }, [loadData, selectedRange.isLive]);

  // Persisted SLE history from the AURA backend. This is the authoritative
  // trend: it survives reloads, redeploys, and a different browser, and it keeps
  // showing the preceding days while a gateway is unreachable. A failed fetch
  // here leaves the previously loaded series on screen rather than clearing it.
  const {
    series: historySeries,
    sources: historySources,
    worstSourceState,
    lastSuccessfulCollectionAt,
    neverCollected: historyNeverCollected,
    error: historyError,
    refresh: refreshHistory,
  } = useMonitoringHistory({
    // Explicit bounds rather than the token: a calendar-day selection has to hit
    // that day's local midnights, which a duration token cannot express.
    start: selectedRange.startIso,
    end: selectedRange.endIso,
    resolutionMinutes: selectedRange.bucketMinutes,
    siteId: selectedSite !== 'all' ? selectedSite : undefined,
    metricFamily: SLE_METRIC_FAMILY,
    // A finished day is immutable, so it is fetched once.
    refreshIntervalMs: selectedRange.isLive ? 60_000 : 0,
    // Only the controller path has a persisted collector; XIQ has no reachable
    // time-series API through the proxy.
    enabled: source === 'controller',
  });

  /**
   * The one deliberate-refresh path: the Refresh buttons and returning to a
   * long-hidden tab.
   *
   * For a live window it moves the window's end to now; the new bounds then
   * reload the SLE model (effect above, as a refresh) and the stored history
   * (its start/end changed). Without that, Refresh re-read the controller but
   * kept the trend on the window resolved at mount. A finished day cannot move,
   * so it re-reads both directly.
   */
  const refreshAll = useCallback(() => {
    if (selectedRange.isLive) {
      pendingRefreshRef.current = true;
      advanceLiveTimeWindows();
      return;
    }
    loadData(true);
    void refreshHistory();
  }, [selectedRange.isLive, loadData, refreshHistory]);

  const refreshAllRef = useRef(refreshAll);
  refreshAllRef.current = refreshAll;
  useEffect(() => onReturnAfterHidden(() => refreshAllRef.current()), []);

  const { sles: slesWithHistory } = mergeSleHistory(wirelessSLEs, historySeries);

  // Whether to say anything about stored-data freshness at all. With no
  // registered source there is nothing to report, and a badge would be noise.
  const showFreshness = source === 'controller' && historySources.length > 0;
  const freshnessState = historyNeverCollected ? 'never_collected' : worstSourceState;

  // Ensure SLE collection is running
  useEffect(() => {
    if (!sleDataCollectionService.isCollectionActive()) {
      sleDataCollectionService.startCollection();
    }
  }, []);

  // Overall score — average of SLEs that actually have data (no-data metrics,
  // e.g. a site with zero clients, are excluded rather than counted as 100%).
  const measuredSLEs = wirelessSLEs.filter((s) => s.hasData !== false);
  const overallScore =
    measuredSLEs.length > 0
      ? measuredSLEs.reduce((sum, s) => sum + s.successRate, 0) / measuredSLEs.length
      : 0;

  // Note: the page is intentionally NOT gated behind `loading` with a full-page
  // spinner. The Infrastructure tab is powered by the Sentinel engine, an
  // independent and fast data source, and must stay reachable even while the
  // slower SLE metrics for the Wireless tab are still loading. The loading state
  // is therefore scoped to the SLE-dependent pieces below (summary bar + the
  // Wireless tab body), leaving the header, the tab bar, and the Infrastructure
  // tab always rendered.
  return (
    <div className="space-y-4">
      {/* Header — wraps as a whole row so the title never breaks mid-phrase
          when the filter controls need the width. */}
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
        <div className="min-w-fit">
          <h2 className="text-3xl tracking-tight whitespace-nowrap">Operational Insights</h2>
          <p className="text-muted-foreground text-sm">
            Service levels &amp; infrastructure health monitoring
            {lastUpdate && (
              <span className="ml-2">&middot; Updated {lastUpdate.toLocaleTimeString()}</span>
            )}
          </p>
          {/* The resolved dates, so a screenshot of this page is unambiguous. */}
          <SelectedRangeLabel range={selectedRange} coverage={selectedCoverage} className="mt-2" />
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          {/* OS1 and XIQ are separate aggregates — their metrics differ, so
              there is no single combined "All Sites". This page used to carry
              its own copy of the grouped dropdown; it now shares the one picker
              so the Site Group hierarchy and the system sites cannot drift
              between here and Access Points. */}
          <SourceSiteSelector
            value={selectedSite}
            onValueChange={setSelectedSite}
            sites={sites}
            xiqSites={xiqSites}
            osSiteValue="id"
          />

          <TimeRangeSelector
            value={timeRange}
            onChange={setTimeRange}
            optionGroups={timeRangeGroups}
            dayStatuses={dayStatuses}
            retentionDays={retentionDays}
            neverCollected={coverageNeverCollected}
            triggerClassName="w-52"
          />

          <Button onClick={refreshAll} variant="outline" disabled={refreshing}>
            <RefreshCw className={`mr-2 h-4 w-4 ${refreshing ? 'animate-spin' : ''}`} />
            Refresh
          </Button>

          {/* Says plainly where the trend came from and how current it is.
              Informational only — it never hides or clears the data below. */}
          {showFreshness && (
            <DataFreshnessBadge
              state={freshnessState}
              lastSuccessfulCollectionAt={lastSuccessfulCollectionAt}
              detail={
                historyError
                  ? 'The last attempt to read stored history failed; showing the previously loaded data.'
                  : null
              }
            />
          )}
        </div>
      </div>

      {/* Summary Bar — SLE-derived, so hidden until the metrics load rather than
          flashing a misleading 0.0%. The Infrastructure tab does not depend on
          any of this. */}
      {!loading && (
        <div className="flex items-center gap-2 flex-wrap">
          {/* Overall score */}
          <div className="flex items-center gap-2 px-3 py-2 rounded-lg bg-muted/30 border border-border/50">
            <Target className="h-4 w-4 text-purple-400" />
            <span className="text-xs font-medium">Overall</span>
            <span
              className="text-sm font-bold"
              style={{
                color:
                  SLE_STATUS_COLORS[
                    overallScore >= 95 ? 'good' : overallScore >= 80 ? 'warn' : 'poor'
                  ].hex,
              }}
            >
              {overallScore.toFixed(1)}%
            </span>
          </div>

          {/* Per-SLE pills - clickable to edit thresholds */}
          {slesWithHistory.map((sle) => (
            <button
              key={sle.id}
              onClick={() => handleSLEClick(sle.id)}
              className="flex items-center gap-1.5 px-2 py-1.5 rounded-lg bg-muted/20 border border-border/30 hover:border-primary/50 hover:bg-muted/40 cursor-pointer transition-all group"
              title={`${sle.description}${
                sle.basis === 'inferred' ? ' (inferred — a proxy, not a direct measurement)' : ''
              }. Click to adjust the threshold.`}
            >
              <span className="text-xs text-muted-foreground group-hover:text-foreground transition-colors">
                {sle.name}
              </span>
              {sle.basis === 'inferred' && (
                <span className="text-[10px] uppercase tracking-wide text-muted-foreground border border-border/50 rounded px-1">
                  inferred
                </span>
              )}
              <span
                className="text-xs font-bold"
                style={{
                  color: sle.hasData === false ? '#6b7280' : SLE_STATUS_COLORS[sle.status].hex,
                }}
              >
                {sle.hasData === false ? '—' : `${sle.successRate.toFixed(1)}%`}
              </span>
              <Settings2 className="h-3 w-3 text-muted-foreground/0 group-hover:text-muted-foreground transition-all" />
            </button>
          ))}
        </div>
      )}

      {/* Context notices (e.g. an SLE unavailable for the active source) */}
      {warnings.length > 0 && wirelessSLEs.length > 0 && (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-600 dark:text-amber-400">
          {warnings.join(' ')}
        </div>
      )}

      {/* Tabs: Wireless / Wired */}
      <Tabs value={activeTab} onValueChange={setActiveTab}>
        <div className="flex items-center justify-between gap-4 flex-wrap">
          <TabsList>
            <TabsTrigger value="wireless" className="flex items-center gap-1.5">
              <Wifi className="h-3.5 w-3.5" />
              Wireless
              <Badge variant="secondary" className="text-xs ml-1">
                {wirelessSLEs.length}
              </Badge>
            </TabsTrigger>
            <TabsTrigger value="infrastructure" className="flex items-center gap-1.5">
              <ShieldCheck className="h-3.5 w-3.5" />
              Infrastructure
              {sentinelBadge.alertCount > 0 ? (
                <Badge
                  variant="outline"
                  className={`text-xs ml-1 ${
                    sentinelBadge.maxSeverity === 'critical'
                      ? 'bg-red-500/15 text-red-500 border-red-500/30'
                      : 'bg-amber-500/15 text-amber-500 border-amber-500/30'
                  }`}
                >
                  {sentinelBadge.maxSeverity === 'critical' && (
                    <AlertCircle className="h-3 w-3 mr-0.5 animate-pulse" />
                  )}
                  {sentinelBadge.alertCount}
                </Badge>
              ) : null}
            </TabsTrigger>
          </TabsList>

          {/* View toggle — dev mode only */}
          {activeTab === 'wireless' && devMode.isUnlocked && (
            <div className="flex items-center rounded-md border border-border/50 p-0.5 bg-muted/30 gap-0.5">
              {(
                [
                  { id: 'radial', label: 'Radial', Icon: Network },
                  { id: 'octopus', label: 'Octopus', Icon: Target },
                  { id: 'honeycomb', label: 'Hex', Icon: Hexagon },
                  { id: 'waterfall', label: 'Waterfall', Icon: AlignLeft },
                ] as const
              ).map(({ id, label, Icon }) => (
                <button
                  key={id}
                  onClick={() => setViewMode(id)}
                  className={`flex items-center gap-1.5 px-3 py-1 rounded text-xs font-medium transition-colors whitespace-nowrap ${
                    viewMode === id
                      ? 'bg-background text-foreground shadow-sm'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  <Icon className="h-3.5 w-3.5 shrink-0" />
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>

        <TabsContent value="wireless" className="mt-4">
          {loading ? (
            <div className="flex items-center justify-center h-64">
              <div className="flex items-center gap-3 text-muted-foreground">
                <RefreshCw className="h-5 w-5 animate-spin" />
                <span>Loading Operational Insights...</span>
              </div>
            </div>
          ) : wirelessSLEs.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-20 text-center">
              <Wifi className="h-12 w-12 text-muted-foreground/40 mb-4" />
              <h3 className="text-base font-medium text-foreground mb-1">No SLE data available</h3>
              <p className="text-sm text-muted-foreground max-w-sm">
                {warnings.length > 0
                  ? warnings.join(' ')
                  : 'SLE metrics require connected clients and access points. Try selecting a different site or time range, or wait for data to be collected.'}
              </p>
              <button
                onClick={refreshAll}
                className="mt-4 flex items-center gap-2 text-sm text-primary hover:underline"
              >
                <RefreshCw className="h-4 w-4" />
                Refresh data
              </button>
            </div>
          ) : (
            <>
              {viewMode === 'radial' && (
                <SLERadialMap
                  sles={slesWithHistory}
                  stations={stations}
                  aps={aps}
                  onClientClick={onClientClick}
                  rootCauseBuilder={source === 'xiq' ? buildXiqRootCause : undefined}
                />
              )}
              {viewMode === 'octopus' && (
                <SLEOctopus
                  sles={slesWithHistory}
                  stations={stations}
                  aps={aps}
                  onClientClick={onClientClick}
                  rootCauseBuilder={source === 'xiq' ? buildXiqRootCause : undefined}
                />
              )}
              {viewMode === 'honeycomb' && (
                <SLEHoneycomb
                  sles={slesWithHistory}
                  stations={stations}
                  aps={aps}
                  onClientClick={onClientClick}
                  rootCauseBuilder={source === 'xiq' ? buildXiqRootCause : undefined}
                />
              )}
              {viewMode === 'waterfall' && (
                <SLEWaterfall
                  sles={slesWithHistory}
                  stations={stations}
                  aps={aps}
                  onClientClick={onClientClick}
                  rootCauseBuilder={source === 'xiq' ? buildXiqRootCause : undefined}
                />
              )}

              {/* Per-site breakdown, worst first — only meaningful on the
                  estate-wide view; a single-site view IS its own breakdown. */}
              {selectedSite === 'all' && source === 'controller' && (
                <div className="mt-4">
                  <SLESiteScoreboard
                    sites={sites}
                    stations={stations}
                    aps={aps}
                    onSelectSite={setSelectedSite}
                  />
                </div>
              )}
            </>
          )}
        </TabsContent>

        <TabsContent value="infrastructure" className="mt-4">
          {/* The Sentinel checks read OS ONE Gateway state; XIQ has no
              equivalent, so gate the tab with an upgrade message instead of an
              empty board — same treatment as the Energy page. */}
          {selectedSite.startsWith('xiq:') ? (
            <InfraOsOneGate />
          ) : (
            <SentinelInfraTab
              onBadgeUpdate={setSentinelBadge}
              siteId={selectedSite !== 'all' ? selectedSite : undefined}
            />
          )}
        </TabsContent>
      </Tabs>

      {/* SLE Threshold Edit Dialog */}
      <Dialog open={thresholdDialogOpen} onOpenChange={setThresholdDialogOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Settings2 className="h-5 w-5 text-primary" />
              {editingMetric && SLE_THRESHOLD_CONFIG[editingMetric]?.label} Threshold
            </DialogTitle>
            <DialogDescription>
              {editingMetric && SLE_THRESHOLD_CONFIG[editingMetric]?.description}
              <br />
              <span className="text-xs text-muted-foreground mt-1 block">
                Site:{' '}
                {selectedSite === 'all'
                  ? 'All Sites'
                  : systemSiteLabel(selectedSite) ||
                    sites.find((s) => s.id === selectedSite)?.name ||
                    selectedSite}
              </span>
            </DialogDescription>
          </DialogHeader>

          {editingMetric && SLE_THRESHOLD_CONFIG[editingMetric] && (
            <div className="space-y-6 py-4">
              {/* Current value display */}
              <div className="text-center">
                <div className="text-4xl font-bold text-primary">
                  {editingValue}
                  <span className="text-lg text-muted-foreground ml-1">
                    {SLE_THRESHOLD_CONFIG[editingMetric].unit}
                  </span>
                </div>
              </div>

              {/* Slider */}
              <div className="space-y-3">
                <Slider
                  value={[editingValue]}
                  onValueChange={([val]) => setEditingValue(val)}
                  min={SLE_THRESHOLD_CONFIG[editingMetric].min}
                  max={SLE_THRESHOLD_CONFIG[editingMetric].max}
                  step={SLE_THRESHOLD_CONFIG[editingMetric].step}
                  className="w-full"
                />
                <div className="flex justify-between text-xs text-muted-foreground">
                  <span>
                    {SLE_THRESHOLD_CONFIG[editingMetric].min}{' '}
                    {SLE_THRESHOLD_CONFIG[editingMetric].unit}
                  </span>
                  <span>
                    {SLE_THRESHOLD_CONFIG[editingMetric].max}{' '}
                    {SLE_THRESHOLD_CONFIG[editingMetric].unit}
                  </span>
                </div>
              </div>

              {/* Manual input */}
              <div className="flex items-center gap-2">
                <Label htmlFor="threshold-value" className="text-sm whitespace-nowrap">
                  Exact value:
                </Label>
                <Input
                  id="threshold-value"
                  type="number"
                  value={editingValue}
                  onChange={(e) => {
                    const val = parseFloat(e.target.value);
                    if (!isNaN(val)) {
                      const config = SLE_THRESHOLD_CONFIG[editingMetric];
                      setEditingValue(Math.min(config.max, Math.max(config.min, val)));
                    }
                  }}
                  min={SLE_THRESHOLD_CONFIG[editingMetric].min}
                  max={SLE_THRESHOLD_CONFIG[editingMetric].max}
                  step={SLE_THRESHOLD_CONFIG[editingMetric].step}
                  className="w-24"
                />
                <span className="text-sm text-muted-foreground">
                  {SLE_THRESHOLD_CONFIG[editingMetric].unit}
                </span>
              </div>

              {/* Reset to default */}
              <Button
                variant="ghost"
                size="sm"
                className="w-full text-muted-foreground"
                onClick={() => setEditingValue(SLE_THRESHOLD_CONFIG[editingMetric].defaultValue)}
              >
                Reset to default ({SLE_THRESHOLD_CONFIG[editingMetric].defaultValue}{' '}
                {SLE_THRESHOLD_CONFIG[editingMetric].unit})
              </Button>
            </div>
          )}

          <DialogFooter className="gap-2 sm:gap-0">
            <Button variant="outline" onClick={() => setThresholdDialogOpen(false)}>
              Cancel
            </Button>
            <Button onClick={handleSaveThreshold}>Save Threshold</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
