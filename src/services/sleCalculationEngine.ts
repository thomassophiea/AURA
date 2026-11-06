/* eslint-disable @typescript-eslint/no-explicit-any */
// Campus Controller API response types are dynamic; any required for raw data processing

/**
 * SLE Calculation Engine
 * Pure functions that compute SLE metrics from raw ExtremeCloud IQ data.
 */

import type { SLEMetric, SLEClassifier, SLETimeSeriesPoint, SLEThresholds } from '../types/sle';
import { getSLEStatus, DEFAULT_SLE_THRESHOLDS } from '../types/sle';
import type { SLEDataPoint } from './sleDataCollection';

// Module-level thresholds that can be updated
let activeThresholds: SLEThresholds = { ...DEFAULT_SLE_THRESHOLDS };

/**
 * Set the active thresholds to use for SLE calculations
 */
export function setActiveThresholds(thresholds: SLEThresholds): void {
  activeThresholds = { ...DEFAULT_SLE_THRESHOLDS, ...thresholds };
}

/**
 * Get the current active thresholds
 */
export function getActiveThresholds(): SLEThresholds {
  return { ...activeThresholds };
}

// ─── Helpers ─────────────────────────────────────────────

function pct(count: number, total: number): number {
  return total > 0 ? parseFloat(((count / total) * 100).toFixed(1)) : 0;
}

/**
 * RSSI in dBm, or null when the Gateway sent a placeholder rather than a
 * reading (0, 65535, -10000 …). A placeholder must neither fail nor pass a
 * signal rule — it is excluded from the denominator.
 */
export function validRssi(s: any): number | null {
  const v = s.rssi ?? s.rss;
  return typeof v === 'number' && v < 0 && v >= -120 ? v : null;
}

/** The AP a station is on. The Gateway's station row calls it accessPointSerialNumber. */
export function stationApSerial(s: any): string {
  return s.accessPointSerialNumber || s.apSerialNumber || s.apSerial || '';
}

/** A station row with no usable IPv4 address — the DHCP-incomplete signal. */
export function hasNoIp(s: any): boolean {
  const ip = s.ipAddress ?? s.ip ?? s.clientIp;
  return !ip || ip === '0.0.0.0' || ip === 'N/A';
}

function buildTimeSeries(
  dataPoints: SLEDataPoint[],
  metricKey: string,
  invertValue = false
): SLETimeSeriesPoint[] {
  const filtered = dataPoints
    .filter((d) => d.metric_key === metricKey)
    .sort((a, b) => a.timestamp - b.timestamp);

  return filtered.map((d) => {
    // Some metrics store failure %, invert to get success %
    const rate = invertValue ? Math.max(0, 100 - d.value) : d.value;
    return {
      timestamp: d.timestamp,
      time: new Date(d.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      successRate: parseFloat(rate.toFixed(1)),
      totalClients: 0,
      affectedClients: 0,
    };
  });
}

// ─── Coverage SLE ────────────────────────────────────────

export function computeCoverage(stations: any[], historicalData: SLEDataPoint[]): SLEMetric {
  // Only clients with a real RSSI reading are scorable.
  const scorable = stations.filter((s) => !s.isWired && validRssi(s) !== null);
  const total = scorable.length;
  const threshold = activeThresholds.coverage.rssiMin;

  // Coverage fails on signal alone. Negotiated tx/rx rates are routinely 100x
  // apart on a healthy idle client (1201 Mbps down / 6 Mbps up at -32 dBm on
  // Secondary Site PEEPS, 2026-11-06), so rate asymmetry is NOT a coverage
  // failure — it is only reported as a classifier among weak-signal clients.
  const weakSignal = scorable.filter((s) => (validRssi(s) as number) < threshold);
  const ratio = (s: any) => {
    const tx = s.transmittedRate || s.txRate || 0;
    const rx = s.receivedRate || s.rxRate || 0;
    return { tx, rx };
  };
  const asymmetryUp = weakSignal.filter((s) => {
    const { tx, rx } = ratio(s);
    return tx > 0 && rx > 0 && rx / tx > 3;
  });
  const asymmetryDown = weakSignal.filter((s) => {
    const { tx, rx } = ratio(s);
    return tx > 0 && rx > 0 && tx / rx > 3;
  });

  const failedCount = weakSignal.length;
  const successRate = total > 0 ? pct(total - failedCount, total) : 100;

  const classifiers: SLEClassifier[] = [
    {
      id: 'weak_signal',
      name: 'Weak Signal',
      impactPercent: failedCount > 0 ? 100 : 0,
      affectedClients: weakSignal.length,
    },
    {
      id: 'asymmetry_uplink',
      name: 'Asymmetry Uplink',
      impactPercent: failedCount > 0 ? pct(asymmetryUp.length, failedCount) : 0,
      affectedClients: asymmetryUp.length,
    },
    {
      id: 'asymmetry_downlink',
      name: 'Asymmetry Downlink',
      impactPercent: failedCount > 0 ? pct(asymmetryDown.length, failedCount) : 0,
      affectedClients: asymmetryDown.length,
    },
  ];

  return {
    id: 'coverage',
    name: 'Coverage',
    scope: 'wireless',
    basis: 'measured',
    successRate,
    status: getSLEStatus(successRate),
    unit: 'percent',
    totalUserMinutes: total,
    affectedUserMinutes: failedCount,
    // The collection buffer stores coverage as percent-GOOD (see
    // sleDataCollection.ts) — inverting it here charted ~13% for a healthy 86%.
    timeSeries: buildTimeSeries(historicalData, 'coverage'),
    classifiers,
    description: `Share of clients whose current RSSI is at or above ${threshold} dBm`,
  };
}

// ─── Throughput SLE ──────────────────────────────────────

export function computeThroughput(stations: any[], historicalData: SLEDataPoint[]): SLEMetric {
  const wireless = stations.filter((s) => !s.isWired);
  const total = wireless.length;
  const minRate = activeThresholds.throughput.minRateBps;

  const belowThreshold = wireless.filter((s) => {
    const tx = s.transmittedRate || s.txRate || 0;
    const rx = s.receivedRate || s.rxRate || 0;
    return tx + rx < minRate && tx + rx > 0; // exclude clients with 0 (idle)
  });

  // Classifier: coverage-related (low RSSI causing low throughput)
  const coverageIssue = belowThreshold.filter((s) => (s.rssi ?? s.rss ?? 0) < -70);
  // Classifier: device capability (older protocols)
  const deviceCap = belowThreshold.filter((s) => {
    const proto = (s.protocol || s.connectionMode || '').toLowerCase();
    return proto.includes('11b') || proto.includes('11g') || proto.includes('802.11a');
  });
  // Classifier: network issues (other)
  const networkIssues = belowThreshold.filter(
    (s) => !coverageIssue.includes(s) && !deviceCap.includes(s)
  );
  // Classifier: capacity (AP overloaded)
  const apClientCounts = new Map<string, number>();
  wireless.forEach((s) => {
    const ap = stationApSerial(s);
    if (ap) apClientCounts.set(ap, (apClientCounts.get(ap) || 0) + 1);
  });
  const capacityIssue = belowThreshold.filter((s) => {
    const ap = stationApSerial(s);
    return (apClientCounts.get(ap) || 0) > 30;
  });

  const successRate = total > 0 ? pct(total - belowThreshold.length, total) : 100;
  const failCount = belowThreshold.length;

  return {
    id: 'throughput',
    name: 'Throughput',
    scope: 'wireless',
    basis: 'inferred',
    successRate,
    status: getSLEStatus(successRate),
    unit: 'percent',
    totalUserMinutes: total,
    affectedUserMinutes: failCount,
    timeSeries: buildTimeSeries(historicalData, 'throughput'),
    classifiers: [
      {
        id: 'coverage',
        name: 'Coverage',
        impactPercent: failCount > 0 ? pct(coverageIssue.length, failCount) : 0,
        affectedClients: coverageIssue.length,
      },
      {
        id: 'device_capability',
        name: 'Device Capability',
        impactPercent: failCount > 0 ? pct(deviceCap.length, failCount) : 0,
        affectedClients: deviceCap.length,
      },
      {
        id: 'network_issues',
        name: 'Network Issues',
        impactPercent: failCount > 0 ? pct(networkIssues.length, failCount) : 0,
        affectedClients: networkIssues.length,
      },
      {
        id: 'capacity',
        name: 'Capacity',
        impactPercent: failCount > 0 ? pct(capacityIssue.length, failCount) : 0,
        affectedClients: capacityIssue.length,
        subClassifiers: [
          {
            id: 'excessive_client_load',
            name: 'Excessive Client Load',
            impactPercent: failCount > 0 ? pct(capacityIssue.length, failCount) : 0,
            affectedClients: capacityIssue.length,
          },
          {
            id: 'wifi_interference',
            name: 'WiFi Interference',
            impactPercent: 0,
            affectedClients: 0,
          },
          {
            id: 'non_wifi_interference',
            name: 'Non-WiFi Interference',
            impactPercent: 0,
            affectedClients: 0,
          },
          {
            id: 'high_bandwidth_util',
            name: 'High Bandwidth Utilization',
            impactPercent: 0,
            affectedClients: 0,
          },
        ],
      },
    ],
    description:
      'Share of active clients whose negotiated tx+rx rate is at least 1 Mbps (PHY rate, not measured throughput)',
  };
}

// ─── AP Health SLE ───────────────────────────────────────

export function computeAPHealth(aps: any[], historicalData: SLEDataPoint[]): SLEMetric {
  const total = aps.length;

  // Disconnected APs
  const disconnected = aps.filter((ap) => {
    const status = (ap.status || ap.connectionState || ap.operationalState || '').toLowerCase();
    // `critical` is the Gateway's own word for an AP it has lost. Same rule as
    // apHealthAffected in server/monitoring/normalizers/sleNormalizer.js.
    return (
      status.includes('disconnect') ||
      status.includes('offline') ||
      status === 'outofservice' ||
      status === 'critical'
    );
  });

  // Low power APs — the Gateway reports these as ethPowerStatus "low"
  const lowPower = aps.filter(
    (ap) =>
      ap.lowPower ||
      (ap.powerMode || '').toLowerCase().includes('low') ||
      (ap.ethPowerStatus || '').toLowerCase() === 'low'
  );

  // Network issues (connectivity but degraded)
  const networkIssue = aps.filter((ap) => {
    const status = (ap.status || ap.connectionState || '').toLowerCase();
    return status.includes('degraded') || status.includes('warning');
  });

  const unhealthy = new Set([
    ...disconnected.map((ap) => ap.serialNumber),
    ...lowPower.map((ap) => ap.serialNumber),
    ...networkIssue.map((ap) => ap.serialNumber),
  ]);

  const successRate = total > 0 ? pct(total - unhealthy.size, total) : 100;

  // AP Disconnected sub-classifiers
  const apDisconnectedSubs: SLEClassifier[] = [
    { id: 'ap_reboot', name: 'AP Reboot', impactPercent: 0, affectedClients: 0 },
    { id: 'site_down', name: 'Site Down', impactPercent: 0, affectedClients: 0 },
    {
      id: 'ap_unreachable',
      name: 'AP Unreachable',
      impactPercent: unhealthy.size > 0 ? pct(disconnected.length, unhealthy.size) : 0,
      affectedClients: disconnected.length,
    },
  ];

  return {
    id: 'ap_health',
    name: 'AP Health',
    scope: 'wireless',
    basis: 'measured',
    successRate,
    status: getSLEStatus(successRate),
    unit: 'percent',
    totalUserMinutes: total,
    affectedUserMinutes: unhealthy.size,
    timeSeries: buildTimeSeries(historicalData, 'ap_health'),
    classifiers: [
      {
        id: 'network',
        name: 'Network',
        impactPercent: unhealthy.size > 0 ? pct(networkIssue.length, unhealthy.size) : 0,
        affectedClients: networkIssue.length,
      },
      {
        id: 'low_power',
        name: 'Low Power',
        impactPercent: unhealthy.size > 0 ? pct(lowPower.length, unhealthy.size) : 0,
        affectedClients: lowPower.length,
      },
      {
        id: 'ap_disconnected',
        name: 'AP Disconnected',
        impactPercent: unhealthy.size > 0 ? pct(disconnected.length, unhealthy.size) : 0,
        affectedClients: disconnected.length,
        subClassifiers: apDisconnectedSubs,
      },
    ],
    description: 'Percentage of access points operating in a healthy state',
  };
}

// ─── Capacity SLE ────────────────────────────────────────

export function computeCapacity(
  stations: any[],
  aps: any[],
  historicalData: SLEDataPoint[]
): SLEMetric {
  const wireless = stations.filter((s) => !s.isWired);

  // Count clients per AP
  const apClientCounts = new Map<string, number>();
  wireless.forEach((s) => {
    const ap = stationApSerial(s);
    if (ap) apClientCounts.set(ap, (apClientCounts.get(ap) || 0) + 1);
  });

  const totalAPs = aps.length || apClientCounts.size;
  const overloaded = Array.from(apClientCounts.entries()).filter(([, count]) => count > 25);

  // Client usage classifier
  const highUsageClients = wireless.filter((s) => {
    const tx = s.transmittedRate || s.txRate || 0;
    const rx = s.receivedRate || s.rxRate || 0;
    return tx + rx > 50_000_000; // > 50 Mbps per client
  });

  const successRate = totalAPs > 0 ? pct(totalAPs - overloaded.length, totalAPs) : 100;
  const failCount = overloaded.length;

  return {
    id: 'capacity',
    name: 'Capacity',
    scope: 'wireless',
    basis: 'measured',
    successRate,
    status: getSLEStatus(successRate),
    unit: 'percent',
    totalUserMinutes: totalAPs,
    affectedUserMinutes: failCount,
    timeSeries: buildTimeSeries(historicalData, 'capacity'),
    classifiers: [
      {
        id: 'client_usage',
        name: 'Client Usage',
        impactPercent: failCount > 0 ? pct(highUsageClients.length, wireless.length) : 0,
        affectedClients: highUsageClients.length,
      },
      { id: 'wifi_interference', name: 'WiFi Interference', impactPercent: 0, affectedClients: 0 },
      {
        id: 'non_wifi_interference',
        name: 'Non-WiFi Interference',
        impactPercent: 0,
        affectedClients: 0,
      },
      {
        id: 'client_count',
        name: 'Client Count',
        impactPercent: failCount > 0 ? 100 : 0,
        affectedClients: overloaded.reduce((sum, [, c]) => sum + c, 0),
      },
    ],
    description: 'Share of APs carrying 25 or fewer wireless clients',
  };
}

// ─── Successful Connects SLE ─────────────────────────────

export function computeSuccessfulConnects(
  stations: any[],
  historicalData: SLEDataPoint[]
): SLEMetric {
  const total = stations.length;

  // The Gateway's station row carries no `authenticated` field, so an explicit
  // `false` is honoured when a source supplies one, and the observable failure
  // on a Gateway is a client that associated but never got an address.
  const authFailed = stations.filter((s) => s.authenticated === false);
  const noIp = stations.filter((s) => s.authenticated !== false && !s.isWired && hasNoIp(s));
  const failCount = authFailed.length + noIp.length;

  const successRate = total > 0 ? pct(total - failCount, total) : 100;

  return {
    id: 'successful_connects',
    name: 'Successful Connects',
    scope: 'wireless',
    basis: 'measured',
    successRate,
    status: getSLEStatus(successRate),
    unit: 'percent',
    totalUserMinutes: total,
    affectedUserMinutes: failCount,
    timeSeries: buildTimeSeries(historicalData, 'successful_connects'),
    classifiers: [
      {
        id: 'authorization',
        name: 'Authorization',
        impactPercent: failCount > 0 ? pct(authFailed.length, failCount) : 0,
        affectedClients: authFailed.length,
      },
      {
        id: 'dhcp',
        name: 'DHCP',
        impactPercent: failCount > 0 ? pct(noIp.length, failCount) : 0,
        affectedClients: noIp.length,
        subClassifiers: [
          {
            id: 'incomplete',
            name: 'No IP Address',
            impactPercent: failCount > 0 ? pct(noIp.length, failCount) : 0,
            affectedClients: noIp.length,
          },
        ],
      },
    ],
    description:
      'Share of currently associated clients that are authenticated and hold an IP address (failed attempts that never associated are not visible)',
  };
}

// ─── Time to Connect SLE ─────────────────────────────────

export function computeTimeToConnect(stations: any[], historicalData: SLEDataPoint[]): SLEMetric {
  // The Gateway exposes no connect duration (client events are a disabled
  // feature on the lab Gateway), so this is an INFERRED metric: a client below
  // -75 dBm is likely to have connected slowly. Only the real count is shown —
  // no invented split between association / auth / DHCP.
  const scorable = stations.filter((s) => !s.isWired && validRssi(s) !== null);
  const total = scorable.length;
  const slowConnects = scorable.filter((s) => (validRssi(s) as number) < -75);
  const successRate = total > 0 ? pct(total - slowConnects.length, total) : 100;
  const failCount = slowConnects.length;

  return {
    id: 'time_to_connect',
    name: 'Time to Connect',
    scope: 'wireless',
    basis: 'inferred',
    successRate,
    status: getSLEStatus(successRate),
    unit: 'percent',
    totalUserMinutes: total,
    affectedUserMinutes: failCount,
    timeSeries: buildTimeSeries(historicalData, 'time_to_connect'),
    classifiers: [
      {
        id: 'weak_signal_at_connect',
        name: 'Weak Signal (inferred slow connect)',
        impactPercent: failCount > 0 ? 100 : 0,
        affectedClients: failCount,
      },
    ],
    description:
      'Inferred: share of clients at or above -75 dBm. The Gateway does not report connect duration',
  };
}

// ─── Roaming SLE ─────────────────────────────────────────

export function computeRoaming(stations: any[], historicalData: SLEDataPoint[]): SLEMetric {
  // Sticky client: held on an AP at poor signal. When the source reports a
  // session uptime the client must also have stayed > 5 min; the Gateway's
  // station row has no uptime, so there the rule is signal alone. No roam
  // events are available, so this is INFERRED and carries no invented split.
  const scorable = stations.filter((s) => !s.isWired && validRssi(s) !== null);
  const total = scorable.length;
  const stickyClients = scorable.filter(
    (s) => (validRssi(s) as number) < -75 && (s.uptime == null || s.uptime > 300)
  );

  const failCount = stickyClients.length;
  const successRate = total > 0 ? pct(total - failCount, total) : 100;

  return {
    id: 'roaming',
    name: 'Roaming',
    scope: 'wireless',
    basis: 'inferred',
    successRate,
    status: getSLEStatus(successRate),
    unit: 'percent',
    totalUserMinutes: total,
    affectedUserMinutes: failCount,
    timeSeries: buildTimeSeries(historicalData, 'roaming'),
    classifiers: [
      {
        id: 'signal_quality',
        name: 'Signal Quality',
        impactPercent: failCount > 0 ? 100 : 0,
        affectedClients: failCount,
        subClassifiers: [
          {
            id: 'sticky_client',
            name: 'Sticky Client',
            impactPercent: failCount > 0 ? 100 : 0,
            affectedClients: failCount,
          },
        ],
      },
    ],
    description:
      'Inferred: share of clients not held below -75 dBm (sticky). No roam events are available',
  };
}

// ─── Aggregate all wireless SLEs ─────────────────────────

export function computeAllWirelessSLEs(
  stations: any[],
  aps: any[],
  historicalData: SLEDataPoint[]
): SLEMetric[] {
  return [
    computeTimeToConnect(stations, historicalData),
    computeSuccessfulConnects(stations, historicalData),
    computeCoverage(stations, historicalData),
    computeRoaming(stations, historicalData),
    computeThroughput(stations, historicalData),
    computeCapacity(stations, aps, historicalData),
    computeAPHealth(aps, historicalData),
  ];
}
