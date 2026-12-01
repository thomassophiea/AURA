import { describe, it, expect } from 'vitest';
import { parseMuDetails, parseMuEvents } from './muEvents';

// Trimmed from GET /v1/stations/{mac}/report?duration=3H&widgetList=muEvent
// on the lab Gateway (11.01), 2026-12-01. Note the Roaming value's bucket
// `timestamp` is days after its real msg.Timestamp.
const report = {
  macAddress: '78:A7:C7:65:B7:A4',
  muEvent: [
    {
      statistics: [
        {
          statName: 'Association',
          values: [
            {
              timestamp: 1795272240000.0,
              msg: {
                ApName: 'AP5020-OSONE-03_MESH_ROOT',
                SSID: 'Skynet',
                Details: 'Network[Skynet] Auth[valid] DevFamily[Apple iOS] FT[None]',
                Timestamp: '1795272218925',
              },
            },
          ],
        },
        {
          statName: 'Disassociation',
          values: [
            {
              timestamp: 1795280000000.0,
              msg: {
                ApName: 'AP4020-OSONE-04_MESH_RELAY',
                SSID: 'Skynet',
                Details: 'Network[Skynet] Cause[Idle timeout] dhcp_rtt[6 ms]',
                Timestamp: '1795279999000',
              },
            },
          ],
        },
        {
          statName: 'Roaming',
          values: [
            {
              timestamp: 1796130720000.0,
              msg: {
                ApName: 'AP4020-OSONE-04_MESH_RELAY',
                SSID: 'Skynet',
                Details: 'Inside Wireless Gateway from AP/Radio[2] to AP/Radio[1] Network[Skynet]',
                Timestamp: '1795277109846',
              },
            },
            // exact duplicate — the widget repeats records across buckets
            {
              timestamp: 1796130780000.0,
              msg: {
                ApName: 'AP4020-OSONE-04_MESH_RELAY',
                SSID: 'Skynet',
                Details: 'Inside Wireless Gateway from AP/Radio[2] to AP/Radio[1] Network[Skynet]',
                Timestamp: '1795277109846',
              },
            },
          ],
        },
        { statName: 'Auth Problem', values: [] },
      ],
    },
  ],
};

describe('parseMuDetails', () => {
  it('extracts bracketed key/value pairs', () => {
    expect(parseMuDetails('Network[Skynet] Cause[Idle timeout] FT[None]')).toEqual({
      Network: 'Skynet',
      Cause: 'Idle timeout',
      FT: 'None',
    });
    expect(parseMuDetails(undefined)).toEqual({});
  });
});

describe('parseMuEvents', () => {
  const events = parseMuEvents(report, '78:A7:C7:65:B7:A4');

  it('uses msg.Timestamp, not the bucket, and sorts chronologically', () => {
    expect(events.map((e) => e.eventType)).toEqual(['Associate', 'Roam', 'Disassociate']);
    expect(events[1].timestamp).toBe('1795277109846');
  });

  it('drops duplicate records', () => {
    expect(events.filter((e) => e.eventType === 'Roam')).toHaveLength(1);
  });

  it('derives the roam source AP from the prior event', () => {
    expect(events[1].previousAp).toBe('AP5020-OSONE-03_MESH_ROOT');
    expect(events[1].apName).toBe('AP4020-OSONE-04_MESH_RELAY');
  });

  it('carries SSID, cause and auth', () => {
    expect(events[0]).toMatchObject({ ssid: 'Skynet', authMethod: 'valid' });
    expect(events[2].context).toBe('Idle timeout');
  });

  it('returns [] for anything without a muEvent widget', () => {
    expect(parseMuEvents({ errors: [] }, 'x')).toEqual([]);
    expect(parseMuEvents(null, 'x')).toEqual([]);
  });
});
