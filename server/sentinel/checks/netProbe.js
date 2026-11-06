/**
 * Shared reachability probes for Sentinel checks: TCP connect with an ICMP
 * fallback, mirroring the approach the RADIUS check established.
 */

import net from 'node:net';
import dgram from 'node:dgram';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const TCP_TIMEOUT_MS = 5000;

// Hosts come from controller configuration fields (free text). Only a plain
// IP or hostname may reach the ping binary — anything else is rejected, and
// execFile (no shell) means even an accepted value cannot chain commands.
const SAFE_HOST_RE = /^[A-Za-z0-9]([A-Za-z0-9.:-]{0,252}[A-Za-z0-9])?$/;

export function isSafeHost(host) {
  return typeof host === 'string' && SAFE_HOST_RE.test(host);
}

export function isLoopback(host) {
  return /^127\.\d+\.\d+\.\d+$/.test(host) || host === '::1' || host === 'localhost';
}

export function tcpConnect(host, port, timeoutMs = TCP_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    socket.setTimeout(timeoutMs);
    socket.on('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.on('timeout', () => {
      socket.destroy();
      resolve(false);
    });
    socket.on('error', () => {
      socket.destroy();
      resolve(false);
    });
    socket.connect(port, host);
  });
}

export async function pingHost(host) {
  if (!isSafeHost(host)) return false;
  try {
    const { stdout } = await execFileAsync('ping', ['-c', '2', '-W', '3', host], {
      timeout: 10000,
    });
    return (
      /\d+ received/.test(stdout) && !/ 0 received/.test(stdout) && !/100% packet loss/.test(stdout)
    );
  } catch {
    return false;
  }
}

/** TCP first (port-specific), ICMP as fallback. */
export async function probeHost(host, port) {
  if (!isSafeHost(host)) return { reachable: false, method: 'invalid-host' };
  if (await tcpConnect(host, port)) return { reachable: true, method: 'tcp' };
  const icmp = await pingHost(host);
  return { reachable: icmp, method: icmp ? 'icmp' : 'none' };
}

// ─── Probe vantage ───────────────────────────────────────────────────────
//
// Every probe runs from the AURA server, not from the Gateway or an AP. When
// AURA is cloud-hosted (Railway) a private address (192.168.x, 10.x …) is not
// routable from it, so a failed probe there is NOT evidence the target is down.

/** 'cloud' or 'lan'. SENTINEL_PROBE_VANTAGE overrides; Railway implies cloud. */
export function probeVantage(env = process.env) {
  const forced = String(env.SENTINEL_PROBE_VANTAGE || '').toLowerCase();
  if (forced === 'lan' || forced === 'cloud') return forced;
  return env.RAILWAY_ENVIRONMENT || env.RAILWAY_ENVIRONMENT_NAME || env.RAILWAY_PROJECT_ID
    ? 'cloud'
    : 'lan';
}

/** RFC1918, CGNAT, link-local and IPv6 ULA/link-local literals. */
export function isPrivateAddress(host) {
  if (typeof host !== 'string') return false;
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    return (
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }
  const h = host.toLowerCase();
  return /^f[cd][0-9a-f]{2}:/.test(h) || /^fe[89ab][0-9a-f]:/.test(h);
}

/**
 * Severity for a target AURA could not reach. A private target seen from a
 * cloud vantage is unverifiable ('info' — excluded from counts and MTTR), not
 * critical.
 */
export function unreachableVerdict(host, vantage = probeVantage()) {
  if (vantage === 'cloud' && isPrivateAddress(host)) {
    return {
      severity: 'info',
      verifiable: false,
      reason: `${host} is a private address and AURA is cloud-hosted, so AURA cannot reach it — this is not evidence the server is down`,
    };
  }
  return { severity: 'critical', verifiable: true, reason: null };
}

let icmpAvailableCache = null;
/** Whether this host can send ICMP at all (containers often cannot). Cached. */
export async function icmpAvailable() {
  if (icmpAvailableCache !== null) return icmpAvailableCache;
  try {
    const { stdout } = await execFileAsync('ping', ['-c', '1', '-W', '1', '127.0.0.1'], {
      timeout: 3000,
    });
    icmpAvailableCache = /1 (packets )?received/.test(stdout);
  } catch {
    icmpAvailableCache = false;
  }
  return icmpAvailableCache;
}
export function resetIcmpCacheForTests() {
  icmpAvailableCache = null;
}

/**
 * One UDP request/response exchange. Resolves:
 *   { outcome: 'reply', data }   — the service answered (it is up)
 *   { outcome: 'refused' }       — ICMP port unreachable: nothing listening
 *   { outcome: 'silent' }        — no answer within the timeout
 *   { outcome: 'invalid-host' }
 */
export function udpExchange(host, port, payload, { timeoutMs = 3000, socketFactory } = {}) {
  if (!isSafeHost(host)) return Promise.resolve({ outcome: 'invalid-host' });
  return new Promise((resolve) => {
    const type = net.isIPv6(host) ? 'udp6' : 'udp4';
    const socket = socketFactory ? socketFactory(type) : dgram.createSocket(type);
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        /* already closed */
      }
      resolve(result);
    };
    const timer = setTimeout(() => done({ outcome: 'silent' }), timeoutMs);
    socket.on('message', (data) => done({ outcome: 'reply', data }));
    socket.on('error', (err) =>
      done({ outcome: err?.code === 'ECONNREFUSED' ? 'refused' : 'silent', error: err?.code })
    );
    // A connected socket is what lets the kernel report ICMP port-unreachable.
    socket.connect(port, host, () => socket.send(payload));
  });
}

/**
 * RADIUS Status-Server (RFC 5997) with a Message-Authenticator. Any reply —
 * even from a server that rejects AURA — proves the RADIUS service is up.
 */
export function buildRadiusStatusServer(secret = '') {
  const id = crypto.randomInt(0, 256);
  const authenticator = crypto.randomBytes(16);
  const attr = Buffer.alloc(18);
  attr[0] = 80; // Message-Authenticator
  attr[1] = 18;
  const len = 20 + attr.length;
  const pkt = Buffer.alloc(len);
  pkt[0] = 12; // Status-Server
  pkt[1] = id;
  pkt.writeUInt16BE(len, 2);
  authenticator.copy(pkt, 4);
  attr.copy(pkt, 20);
  const mac = crypto.createHmac('md5', String(secret)).update(pkt).digest();
  mac.copy(pkt, 22);
  return pkt;
}

export function radiusProbe(host, port, secret = '', opts = {}) {
  return udpExchange(host, port, buildRadiusStatusServer(secret), opts);
}

/** DNS query for the root NS set. Any response (even REFUSED) proves DNS is up. */
export function buildDnsQuery() {
  const pkt = Buffer.alloc(17);
  pkt.writeUInt16BE(crypto.randomInt(0, 65536), 0);
  pkt.writeUInt16BE(0x0100, 2); // recursion desired
  pkt.writeUInt16BE(1, 4); // one question
  // pkt[12] = 0: root name; then QTYPE=NS(2), QCLASS=IN(1)
  pkt.writeUInt16BE(2, 13);
  pkt.writeUInt16BE(1, 15);
  return pkt;
}

export function dnsProbe(host, opts = {}) {
  return udpExchange(host, 53, buildDnsQuery(), opts);
}
