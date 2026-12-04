import { toast } from 'sonner';
import { cacheService, CACHE_TTL } from './cache';
import { logger } from './logger';
import { isSystemSiteKey } from './siteCatalog';
import { parseMuEvents } from '../lib/muEvents';
import { normalizeStationRates } from '../lib/stationRates';

/**
 * How long a completed GET stays replayable.
 *
 * Sized to a navigation burst, not to data freshness. Measured on Integration,
 * clicking Dashboard → Devices → Clients → Dashboard → Devices at demo speed
 * issued the same `/v1/aps/query` nine times and `/v1/stations` six times inside
 * ~7 seconds. Two seconds collapses that to one call each while remaining far
 * shorter than any polling interval in the app (the fastest is 30s), so no
 * component ever observes data older than it would have anyway.
 */
const BURST_TTL_MS = 2000;

/** Hard ceiling on burst-cache entries, so a long session cannot grow it without bound. */
const MAX_BURST_ENTRIES = 120;

/**
 * Timeout for the fleet-wide reads (`/v1/aps/query`, stations). Measured on the
 * lab Gateway at 0.02–13s depending on load, so the generic 6s default failed
 * them exactly when the network was busiest.
 */
export const READ_TIMEOUT_MS = 20_000;

/** Backoff after a 429 that carries no usable Retry-After. */
const DEFAULT_RATE_LIMIT_BACKOFF_MS = 10_000;
/** Never lock the whole UI out for longer than this, whatever the server asks. */
const MAX_RATE_LIMIT_BACKOFF_MS = 60_000;

/**
 * Turn a `Retry-After` header (delta-seconds or an HTTP date) into a backoff in
 * ms, clamped to [1s, 60s]. Missing or unparseable → 10s.
 */
export function parseRetryAfterMs(header: string | null | undefined, nowMs = Date.now()): number {
  if (!header || !header.trim()) return DEFAULT_RATE_LIMIT_BACKOFF_MS;
  const value = header.trim();
  let ms: number;
  if (/^\d+(\.\d+)?$/.test(value)) {
    ms = Number(value) * 1000;
  } else {
    const at = Date.parse(value);
    if (Number.isNaN(at)) return DEFAULT_RATE_LIMIT_BACKOFF_MS;
    ms = at - nowMs;
  }
  return Math.min(MAX_RATE_LIMIT_BACKOFF_MS, Math.max(1000, ms));
}
import {
  isNetworkError,
  isServerError,
  isTimeoutError,
  getUserFriendlyMessage,
  parseError,
  withRetry,
  ERROR_TYPES,
  type RetryOptions,
} from './errorHandler';
import type {
  AccessPoint,
  APDetails,
  APStation,
  APAlarm,
  APAlarmCategory,
  APQueryColumn,
  APInsightsResponse,
  APPlatform,
  APHardwareType,
  APEvent,
  AuthResponse,
  ApiCallLog,
  AaaPolicy,
  ClassOfService,
  ClientInsightsResponse,
  OSOneInfo,
  OSOneSystemInfo,
  OSOneManufacturingInfo,
  QueryOptions,
  Role,
  RRMEvent,
  Service,
  Site,
  SiteStats,
  Station,
  StationEvent,
  StationEventsResponse,
  Topology,
} from '../types/api';
import type { ControllerIdentity } from '../types/controllerIdentity';
import type { ApRegistrationSettings } from '../types/configure/apRegistration';

// Use proxy in production, direct connection in development.
// `VITE_USE_PROXY=true` forces proxy mode in dev too — useful when the
// controller's CORS / self-signed cert blocks direct browser calls. With
// it set, requests flow browser → Vite → server.js → controller, matching
// the production path exactly.
const useProxy =
  import.meta.env.VITE_USE_PROXY === 'true' ||
  import.meta.env.PROD ||
  window.location.hostname !== 'localhost';
const devBaseUrl = import.meta.env.VITE_DEV_CAMPUS_CONTROLLER_URL || 'https://localhost:443';
const BASE_URL = useProxy
  ? '/api/management' // Proxy through our Express server
  : `${devBaseUrl}/management`; // Direct connection in development from env var
const isProduction = useProxy;

// Dynamic controller URL support
let DYNAMIC_CONTROLLER_URL: string | null = null;

logger.log(
  '[API Service] Environment:',
  isProduction ? 'Production (using proxy)' : 'Development (direct)'
);
logger.log('[API Service] BASE_URL:', BASE_URL);

/** Read the currently-active dynamic controller origin (null = use default). */
export function getDynamicControllerUrl(): string | null {
  return DYNAMIC_CONTROLLER_URL;
}

// Function to get current base URL (supports dynamic controller switching)
export function getBaseUrl(): string {
  // In production, always use the proxy - the X-Controller-URL header handles routing
  if (isProduction) {
    return BASE_URL; // Always /api/management in production
  }
  // In development, use dynamic controller URL if set
  if (DYNAMIC_CONTROLLER_URL) {
    return `${DYNAMIC_CONTROLLER_URL}/management`;
  }
  return BASE_URL;
}

/**
 * A cache key scoped to the active controller.
 *
 * Every client-side cache of controller data must use this: in a
 * multi-controller session an unscoped key serves one Gateway's roles,
 * topologies or columns for another until the TTL runs out.
 */
export function controllerScopedKey(name: string): string {
  return `${name}:${DYNAMIC_CONTROLLER_URL ?? 'default'}`;
}

// Type definitions moved to src/types/api.ts for maintainability
export type {
  LoginCredentials,
  AuthResponse,
  ApiError,
  AccessPoint,
  APQueryColumn,
  APStation,
  Station,
  StationEvent,
  StationTrafficStats,
  APEvent,
  RRMEvent,
  StationEventsResponse,
  APAlarm,
  APAlarmType,
  APAlarmCategory,
  APInsightsDataPoint,
  APInsightsStatistic,
  APInsightsReport,
  APInsightsResponse,
  ClientAppGroupData,
  ClientInsightsResponse,
  APRadio,
  APDetails,
  APPlatform,
  APHardwareType,
  Service,
  Role,
  ClassOfService,
  Topology,
  AaaPolicy,
  Site,
  Country,
  SiteStats,
  ApiCallLog,
  OSOneExternalService,
  OSOneDiskPartition,
  OSOnePortInterface,
  OSOneSystemInfo,
  OSOneManufacturingInfo,
  OSOneInfo,
  QueryOptions,
} from '../types/api';

/**
 * Read one key from localStorage without ever throwing.
 *
 * Used only on the import-time path in the constructor; the rest of this class
 * touches localStorage from inside methods, where a throw is attributable and
 * recoverable.
 */
function readStoredToken(key: string): string | null {
  try {
    return globalThis.localStorage?.getItem?.(key) ?? null;
  } catch {
    // Private-browsing quota errors and disabled storage both land here.
    return null;
  }
}

class ApiService {
  private accessToken: string | null = null;
  private refreshToken: string | null = null;
  private pendingRequests = new Set<AbortController>();
  private requestCounter = 0;
  private sessionExpiredHandler: (() => void) | null = null;
  private loginPromise: Promise<AuthResponse> | null = null; // Store ongoing login promise
  private rateLimitedUntil: number = 0;
  /** The one token refresh in flight, shared by every concurrent 401. */
  private refreshPromise: Promise<void> | null = null;
  private inflightRequests = new Map<string, Promise<Response>>();
  /**
   * Deadline extenders for in-flight GETs, keyed like `inflightRequests`.
   *
   * A caller that joins an in-flight request must not inherit a SHORTER
   * timeout than it asked for. Measured 2026-10-08: the SLE collection service
   * fired `/v1/stations` with the 6 s default at login, the SLE provider's 30 s
   * read joined it, and both were aborted at 6.0 s while the Gateway was 7.4 s
   * into answering — then retried, doubling the Gateway's heaviest read and
   * delaying Operational Insights to 15-30 s.
   */
  private inflightDeadlines = new Map<string, (timeoutMs: number) => void>();

  /**
   * Freshly-completed GET responses, kept for a very short window.
   *
   * This is a *burst* cache, not a data cache. It exists because navigating
   * between pages remounts components that each independently ask for the same
   * fleet-wide resource (`/v1/aps/query`, `/v1/stations`), and a demo operator
   * clicking quickly can request the same endpoint five or six times in a couple
   * of seconds. In-flight dedup alone does not catch that: by the time the
   * second component mounts, the first request has already resolved, so there is
   * nothing in flight to join.
   *
   * The window is deliberately short (see BURST_TTL_MS) — long enough to
   * collapse a navigation burst, short enough that it can never be the reason a
   * user sees stale state. Anything needing real freshness semantics still
   * refetches on its own cadence, and writes clear the cache outright.
   */
  private burstCache = new Map<
    string,
    { body: string; status: number; statusText: string; at: number }
  >();

  // Developer mode API logging
  private apiCallLogs: ApiCallLog[] = [];
  private apiLogSubscribers = new Set<(log: ApiCallLog) => void>();
  private maxLogs = 500; // Maximum number of logs to keep
  /** Opt-in: record full response bodies in the API log. Off unless the dev panel is open. */
  private captureApiLogBodies = false;

  constructor() {
    // Load tokens from localStorage on initialization.
    //
    // Read defensively: this runs at module *import* time, because the singleton
    // is constructed at the bottom of this file. Any environment where
    // `localStorage` is absent or only partially implemented — a Node runtime
    // with its own experimental `localStorage` global shadowing jsdom's, a test
    // that stubs the global with a partial object, SSR — would otherwise throw
    // during import and take down every module that transitively imports this
    // one, with a stack trace pointing at an unrelated file. A missing token
    // store is a recoverable "not signed in", never an import-time crash.
    this.accessToken = readStoredToken('access_token');
    this.refreshToken = readStoredToken('refresh_token');
  }

  /**
   * Set a dynamic base URL for multi-controller support
   * @param url The controller URL (e.g., https://controller.example.com)
   */
  setBaseUrl(url: string | null) {
    const previous = DYNAMIC_CONTROLLER_URL;
    // In production, the X-Controller-URL header should be the controller origin
    // (without /management) because the proxy path already includes /management.
    if (url && isProduction) {
      DYNAMIC_CONTROLLER_URL = url.replace(/\/management\/?$/, '');
    } else {
      DYNAMIC_CONTROLLER_URL = url;
    }
    if (DYNAMIC_CONTROLLER_URL !== previous) {
      // A different Gateway: nothing read from the previous one may be replayed,
      // and its rate-limit lockout does not apply to this one.
      this.clearClientCaches();
      this.rateLimitedUntil = 0;
    }
    logger.log('[API Service] Dynamic controller URL set to:', DYNAMIC_CONTROLLER_URL || 'default');
  }

  /**
   * Get the current base URL
   */
  getBaseUrl(): string {
    return getBaseUrl();
  }

  /**
   * Build query string from QueryOptions
   * Supports field projection, pagination, sorting, and custom params
   */
  private buildQueryString(options?: QueryOptions): string {
    if (!options) return '';

    const params: string[] = [];

    // Field projection
    if (options.fields && options.fields.length > 0) {
      params.push(`fields=${options.fields.join(',')}`);
    }

    // Pagination
    if (options.limit !== undefined) {
      params.push(`limit=${options.limit}`);
    }
    if (options.offset !== undefined) {
      params.push(`offset=${options.offset}`);
    }

    // Sorting
    if (options.sortBy) {
      params.push(`sortBy=${options.sortBy}`);
    }
    if (options.sortOrder) {
      params.push(`sortOrder=${options.sortOrder}`);
    }

    // Custom params
    if (options.params) {
      Object.entries(options.params).forEach(([key, value]) => {
        params.push(`${key}=${encodeURIComponent(String(value))}`);
      });
    }

    return params.length > 0 ? `?${params.join('&')}` : '';
  }

  async login(userId: string, password: string): Promise<AuthResponse> {
    // If a login is already in progress, return the existing promise
    if (this.loginPromise) {
      logger.log('[Auth] Login already in progress, returning existing promise');
      return this.loginPromise;
    }

    // Create and store the login promise
    this.loginPromise = this._performLogin(userId, password);

    try {
      const result = await this.loginPromise;
      this.loginPromise = null; // Clear the promise on success
      return result;
    } catch (error) {
      this.loginPromise = null; // Clear the promise on error
      throw error;
    }
  }

  private async _performLogin(userId: string, password: string): Promise<AuthResponse> {
    // Validate inputs
    if (!userId.trim()) {
      throw new Error('User ID is required');
    }
    if (!password.trim()) {
      throw new Error('Password is required');
    }

    // Try multiple authentication formats as different Extreme Platform ONE versions may expect different formats
    const authFormats = [
      // Format 1: JSON with camelCase grantType and userId (Extreme Networks standard)
      {
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          grantType: 'password',
          userId: userId.trim(),
          password: password,
        }),
      },
      // Format 2: JSON with snake_case grant_type and userId (OAuth 2.0 standard)
      {
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          grant_type: 'password',
          userId: userId.trim(),
          password: password,
        }),
      },
      // Format 3: JSON with camelCase and scope field
      {
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          grantType: 'password',
          userId: userId.trim(),
          password: password,
          scope: '',
        }),
      },
      // Format 4: JSON with snake_case grant_type and scope field
      {
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          grant_type: 'password',
          userId: userId.trim(),
          password: password,
          scope: '',
        }),
      },
      // Format 5: JSON with username field instead of userId (camelCase)
      {
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          grantType: 'password',
          username: userId.trim(),
          password: password,
        }),
      },
      // Format 6: JSON with username field instead of userId (snake_case)
      {
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          grant_type: 'password',
          username: userId.trim(),
          password: password,
        }),
      },
    ];

    let lastError: Error | null = null;
    let credentialError: Error | null = null; // Prioritize 401 errors over format errors

    for (let i = 0; i < authFormats.length; i++) {
      const format = authFormats[i];

      try {
        // Only log first format attempt to reduce console noise
        if (i === 0) {
          logger.log(`Attempting authentication...`);
        }

        // Add timeout for login requests
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 8000); // 8 second timeout for login

        const response = await fetch(`${getBaseUrl()}/v1/oauth2/token`, {
          method: 'POST',
          signal: controller.signal,
          ...format,
        });

        clearTimeout(timeoutId);

        if (response.ok) {
          const authResponse: AuthResponse = await response.json();

          // Store tokens and user info
          this.accessToken = authResponse.access_token;
          this.refreshToken = authResponse.refresh_token;
          localStorage.setItem('access_token', authResponse.access_token);
          localStorage.setItem('refresh_token', authResponse.refresh_token);
          localStorage.setItem('admin_role', authResponse.adminRole);
          localStorage.setItem('user_email', userId.trim()); // Store the username/email

          // Exchange the fresh controller login for an AURA session cookie
          // (identity, role, audit attribution) — the server reads identity
          // from the token, not from us. Fire-and-forget: identity trouble
          // must never block a working controller login.
          this.establishAuraSession().catch(() => undefined);

          logger.log(`✅ Login successful`);
          return authResponse;
        } else {
          const errorText = await response.text();
          let errorMessage = `Authentication failed (${response.status})`;

          // Try to parse structured error response
          try {
            const errorData = JSON.parse(errorText);
            if (errorData.errors && errorData.errors.length > 0) {
              const firstError = errorData.errors[0];
              errorMessage = firstError.errorMessage || errorMessage;
            }
          } catch (parseError) {
            // If parsing fails, use the raw error text
            if (errorText.length > 0 && errorText.length < 200) {
              errorMessage = errorText;
            }
          }

          const currentError = new Error(errorMessage);

          // Prioritize 401 errors (wrong credentials) over 422 errors (wrong format)
          if (response.status === 401) {
            credentialError = currentError;
            // Don't log each failed format to reduce noise - we'll throw the error at the end
          }

          lastError = currentError;
        }
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') {
          lastError = new Error(`Authentication timed out after 8 seconds`);
        } else {
          lastError =
            error instanceof Error ? error : new Error(`Network error during authentication`);
        }
      }
    }

    // If all formats failed, throw the credential error (401) if we have one, otherwise the last error
    if (credentialError) {
      logger.error('❌ Authentication failed: Invalid credentials');
      throw credentialError;
    } else {
      logger.error('❌ Authentication failed: Unable to connect to server');
      throw lastError || new Error('Login failed with all authentication formats');
    }
  }

  async logout(): Promise<void> {
    // Cancel all pending requests first
    this.cancelAllRequests();

    // One session's responses must never be replayable into the next.
    this.clearClientCaches();
    this.inflightRequests.clear();

    if (this.accessToken) {
      try {
        await fetch(`${getBaseUrl()}/v1/oauth2/token/${this.accessToken}`, {
          method: 'DELETE',
          headers: {
            Authorization: `Bearer ${this.accessToken}`,
            Accept: 'application/json',
          },
        });
      } catch (error) {
        logger.error('Logout error:', error);
      }
    }

    // Clear tokens and user info
    this.accessToken = null;
    this.refreshToken = null;
    localStorage.removeItem('access_token');
    localStorage.removeItem('refresh_token');
    localStorage.removeItem('admin_role');
    localStorage.removeItem('user_email');
  }

  async makeAuthenticatedRequest(
    endpoint: string,
    options: RequestInit = {},
    timeoutMs: number = 6000
  ): Promise<Response> {
    if (!this.accessToken) {
      throw new Error('No access token available');
    }

    if (Date.now() < this.rateLimitedUntil) {
      throw new Error('RATE_LIMITED: Controller is rate-limiting requests, backing off');
    }

    const isGet = !options.method || options.method.toUpperCase() === 'GET';
    if (!isGet) {
      // Any write invalidates the burst cache wholesale. It is small and cheap
      // to refill, and a user who just changed something must never be shown a
      // pre-write response because a 2-second window had not elapsed.
      this.burstCache.clear();
      return this._executeAuthenticatedRequest(endpoint, options, timeoutMs);
    }

    // Scoped to the controller: the same path on two Gateways is two resources.
    const key = controllerScopedKey(endpoint);

    // 1. Served from a just-completed identical GET, if one is fresh enough.
    const cached = this.burstCache.get(key);
    if (cached) {
      if (Date.now() - cached.at <= BURST_TTL_MS) {
        return this.responseFromCache(cached);
      }
      this.burstCache.delete(key);
    }

    // 2. Joined to an identical GET that is already in flight.
    //
    // Each caller MUST get its own Response. A Response body is a one-shot
    // stream, so handing the same instance to two awaiting callers makes the
    // second one throw "Body has already been read" — which surfaced as tables
    // that loaded or came up empty depending on component mount order.
    const existing = this.inflightRequests.get(key);
    if (existing) {
      this.inflightDeadlines.get(key)?.(timeoutMs);
      return existing.then((r) => r.clone());
    }

    const promise = this._executeAuthenticatedRequest(
      endpoint,
      options,
      timeoutMs,
      false,
      (extend) => this.inflightDeadlines.set(key, extend)
    ).then(async (response) => {
      // Only successful JSON responses are worth replaying; errors and
      // redirects must re-hit the controller so transient failures recover.
      if (response.ok) {
        try {
          const body = await response.clone().text();
          this.burstCache.set(key, {
            body,
            status: response.status,
            statusText: response.statusText,
            at: Date.now(),
          });
          if (this.burstCache.size > MAX_BURST_ENTRIES) {
            const oldest = this.burstCache.keys().next().value;
            if (oldest !== undefined) this.burstCache.delete(oldest);
          }
        } catch {
          // Unreadable body — just don't cache it.
        }
      }
      return response;
    });

    this.inflightRequests.set(key, promise);
    promise
      .finally(() => {
        this.inflightRequests.delete(key);
        this.inflightDeadlines.delete(key);
      })
      .catch(() => {});
    // The originating caller gets a clone too, so the cached copy above and
    // every joined caller read from independent streams.
    return promise.then((r) => r.clone());
  }

  /** Rebuild a real Response from a burst-cache entry. */
  private responseFromCache(entry: {
    body: string;
    status: number;
    statusText: string;
  }): Promise<Response> {
    return Promise.resolve(
      new Response(entry.body, {
        status: entry.status,
        statusText: entry.statusText,
        headers: { 'Content-Type': 'application/json', 'X-AURA-Cache': 'burst' },
      })
    );
  }

  /**
   * Drop replayable GET responses.
   *
   * Called after a mutation lands so the next read reflects it, and on logout so
   * one session's data can never be replayed into the next.
   */
  clearBurstCache(): void {
    this.burstCache.clear();
  }

  /**
   * Drop every client-side copy of controller data: the burst cache and the
   * TTL cache (sites, roles, topologies, AP columns, …).
   *
   * Called on a controller switch and on logout, so neither another Gateway nor
   * another session can be shown this one's data.
   */
  clearClientCaches(): void {
    this.burstCache.clear();
    cacheService.clearAll();
  }

  private async _executeAuthenticatedRequest(
    endpoint: string,
    options: RequestInit = {},
    timeoutMs: number = 6000,
    isAuthRetry: boolean = false,
    exposeDeadline?: (extend: (timeoutMs: number) => void) => void
  ): Promise<Response> {
    // The token this attempt is sent with. On a 401 it tells us whether a
    // concurrent request has already refreshed it (so we only need to retry).
    const tokenUsed = this.accessToken;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${tokenUsed}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      ...(options.headers as Record<string, string>),
    };

    // Add dynamic controller URL header for multi-controller proxy routing
    if (DYNAMIC_CONTROLLER_URL && isProduction) {
      headers['X-Controller-URL'] = DYNAMIC_CONTROLLER_URL;
    }

    // Controller reads are live state. Without `no-store` a browser or an
    // intermediary may answer a GET from its HTTP cache, which is how a
    // deliberate Refresh could still show the previous figures.
    const isGetRequest = !options.method || options.method.toUpperCase() === 'GET';
    const cacheMode: RequestInit['cache'] =
      options.cache ?? (isGetRequest ? 'no-store' : undefined);

    // Create AbortController for timeout and cancellation
    const controller = new AbortController();
    this.pendingRequests.add(controller);

    // Distinguishes our own timeout from a cancellation (logout, navigation):
    // both surface as AbortError, but only one says anything about the Gateway.
    let timedOut = false;
    const timerStart = Date.now();
    let deadline = timerStart + timeoutMs;
    const onTimeout = () => {
      timedOut = true;
      controller.abort();
    };
    let timeoutId = setTimeout(onTimeout, timeoutMs);
    // Lets a caller joining this in-flight GET push the deadline out to its own
    // budget. Never shortens it.
    exposeDeadline?.((requestedMs: number) => {
      const requested = timerStart + requestedMs;
      if (timedOut || requested <= deadline) return;
      clearTimeout(timeoutId);
      deadline = requested;
      timeoutId = setTimeout(onTimeout, Math.max(0, deadline - Date.now()));
    });

    const requestId = ++this.requestCounter;
    const startTime = Date.now();

    // Simple analytics endpoint detection - avoid complex logic
    const isAnalyticsEndpoint =
      endpoint.includes('/sites/report') ||
      endpoint.includes('/aps/report') ||
      endpoint.includes('/reports/') ||
      endpoint.includes('/alerts') ||
      endpoint.includes('/devices') ||
      endpoint.includes('/globalsettings') ||
      endpoint.includes('/stations') ||
      endpoint.includes('report/widgets') ||
      endpoint.includes('/events') ||
      endpoint.includes('/countries') ||
      endpoint.includes('/roles') || // Roles endpoint may not be available on all systems
      endpoint.includes('/notifications') || // Notifications are optional
      endpoint.includes('/services'); // Services may not be available on all systems

    if (!isAnalyticsEndpoint) {
      logger.log(`[Request ${requestId}] Starting: ${endpoint}`);
    }

    // Log API call for developer mode
    const apiLog: ApiCallLog = {
      id: requestId,
      timestamp: new Date(),
      method: (options.method || 'GET').toUpperCase(),
      endpoint: endpoint,
      isPending: true,
      requestBody: options.body ? this.safeParseJSON(options.body) : undefined,
    };
    this.addApiLog(apiLog);

    let response: Response;
    try {
      response = await fetch(`${getBaseUrl()}${endpoint}`, {
        ...options,
        ...(cacheMode ? { cache: cacheMode } : {}),
        headers,
        signal: controller.signal,
      });

      const duration = Date.now() - startTime;

      if (!isAnalyticsEndpoint) {
        logger.log(`[Request ${requestId}] Completed: ${endpoint} (${response.status})`);
      }

      // Capture the response body for the developer-mode API log — but only
      // when someone is actually looking at it.
      //
      // This used to run unconditionally on every request: clone the response,
      // read the whole body to text, then JSON.parse it, purely to populate a
      // panel that is hidden by default. On `/v3/profiles` that is a second
      // full read and parse of a 248 KB payload on the main thread, per call,
      // for nobody. Subscriber count is not the right gate — the connection
      // indicator subscribes for the whole session and only reads `status` — so
      // body capture is opt-in via setApiLogBodyCapture(), which the developer
      // API panel turns on while it is open.
      let responseBody: any = undefined;
      if (this.captureApiLogBodies) {
        try {
          const text = await response.clone().text();
          responseBody = this.safeParseJSON(text);
        } catch {
          // Ignore errors reading response body for logging
        }
      }

      // Update API log with response
      this.updateApiLog(requestId, {
        status: response.status,
        duration,
        responseBody: this.truncateResponseBody(responseBody),
        isPending: false,
      });

      clearTimeout(timeoutId);
      this.pendingRequests.delete(controller);
    } catch (error) {
      const duration = Date.now() - startTime;
      clearTimeout(timeoutId);
      this.pendingRequests.delete(controller);

      // Parse the error using centralized error handler
      const errorDetails = parseError(error);

      // An abort we did not cause by timing out is a cancellation (logout,
      // controller switch, navigation). It says nothing about Gateway health,
      // so the connection indicator must not count it as a failure.
      const cancelled = !timedOut && error instanceof Error && error.name === 'AbortError';

      // Update API log with error
      this.updateApiLog(requestId, {
        duration,
        error: errorDetails.message,
        isPending: false,
        ...(cancelled ? { cancelled: true } : {}),
      });

      if (error instanceof Error) {
        // Handle timeout errors
        if (isTimeoutError(error)) {
          if (!isAnalyticsEndpoint) {
            logger.warn(`Request to ${endpoint} timed out after ${timeoutMs}ms`);
          }

          if (isAnalyticsEndpoint) {
            throw new Error(`SUPPRESSED_ANALYTICS_ERROR: Request timeout for ${endpoint}`);
          }

          throw new Error(getUserFriendlyMessage(error));
        }

        // Handle network errors with user-friendly messages
        if (isNetworkError(error)) {
          if (isAnalyticsEndpoint) {
            throw new Error(`SUPPRESSED_ANALYTICS_ERROR: ${endpoint}`);
          }

          logger.warn(`Network error for ${endpoint}: ${error.message}`);
          throw new Error(getUserFriendlyMessage(error));
        }

        if (!isAnalyticsEndpoint) {
          logger.warn(`Request to ${endpoint} failed:`, error.message);
        }

        // Use user-friendly message for other errors
        throw new Error(getUserFriendlyMessage(error));
      }
      throw new Error('An unexpected error occurred. Please try again.');
    }

    // Status handling sits outside the try above on purpose: errors raised here
    // (RATE_LIMITED, SUPPRESSED_*, Session expired) are machine-readable markers
    // that callers and App.tsx match on. Inside the try they were rewritten by
    // the catch into generic prose, which is also why makeRequestWithRetry kept
    // retrying a rate-limited Gateway.
    if (response.status === 429) {
      this.enterRateLimit(response.headers.get('Retry-After'));
      throw new Error('RATE_LIMITED: Controller is rate-limiting requests, backing off');
    }

    if (response.status === 401) {
      // Endpoints whose 401 must never log the user out on its own. They still
      // refresh-and-retry like everything else — skipping that is what left the
      // dashboard's clients, WLANs and alerts silently stale after token expiry.
      const isNonCriticalEndpoint =
        endpoint.includes('/stations') ||
        endpoint.includes('/services') ||
        endpoint.includes('/notifications') ||
        endpoint.includes('/alerts') ||
        endpoint.includes('/events') ||
        endpoint.includes('/report') ||
        endpoint.includes('/reports') ||
        endpoint.includes('/analytics');
      const isOptional = isNonCriticalEndpoint || isAnalyticsEndpoint;
      const suppressedAuthError = () =>
        new Error(
          `${isAnalyticsEndpoint ? 'SUPPRESSED_ANALYTICS_ERROR' : 'SUPPRESSED_NON_CRITICAL_ERROR'}: Authentication required for ${endpoint}`
        );

      // One refresh-and-retry per request. If another request already rotated
      // the token while this one was in flight, just retry with the new one.
      const alreadyRefreshed = !!this.accessToken && this.accessToken !== tokenUsed;
      if (!isAuthRetry && (alreadyRefreshed || this.refreshToken)) {
        let refreshFailure: unknown = null;
        if (!alreadyRefreshed) {
          try {
            await this.refreshAccessToken();
          } catch (refreshError) {
            refreshFailure = refreshError ?? new Error('Token refresh failed');
          }
        }

        if (refreshFailure === null) {
          // Retry directly — bypass inflight dedup so we don't return the stale promise
          return this._executeAuthenticatedRequest(endpoint, options, timeoutMs, true);
        }

        const isRateLimited =
          refreshFailure instanceof Error && refreshFailure.message.includes('RATE_LIMITED');
        if (isRateLimited) {
          throw new Error('RATE_LIMITED: Token refresh rate-limited');
        }
        if (isOptional) {
          // An optional endpoint does not get to end the session; the next
          // critical request meets the same failed refresh and does that.
          throw suppressedAuthError();
        }
        logger.log('Token refresh failed, clearing authentication state');
        await this.logout();
        if (this.sessionExpiredHandler) {
          this.sessionExpiredHandler();
        }
        throw new Error('Session expired. Please login again.');
      }

      // Final failure: no way to refresh, or the retry with a fresh token was
      // refused too. Only now is the console-noise suppression applied.
      if (isOptional) {
        logger.warn(
          `Authentication failed for ${endpoint}, but not logging out (non-critical endpoint)`
        );
        throw suppressedAuthError();
      }
      logger.log('Authentication required, clearing authentication state');
      await this.logout();
      if (this.sessionExpiredHandler) {
        this.sessionExpiredHandler();
      }
      throw new Error('Session expired. Please login again.');
    }

    return response;
  }

  /**
   * Back off from the controller after a 429.
   *
   * Honours `Retry-After` (seconds or an HTTP date), capped at 60s and
   * defaulting to 10s. The viewer is told once per lockout — previously every
   * request failed with RATE_LIMITED for a full minute and the page simply
   * stopped updating with no explanation.
   */
  private enterRateLimit(retryAfter: string | null): void {
    const wasLimited = Date.now() < this.rateLimitedUntil;
    const backoffMs = parseRetryAfterMs(retryAfter);
    this.rateLimitedUntil = Math.max(this.rateLimitedUntil, Date.now() + backoffMs);
    if (wasLimited) return;
    try {
      toast.warning('The Gateway is rate-limiting requests', {
        id: 'gateway-rate-limited',
        description: `Pausing requests for ${Math.ceil(backoffMs / 1000)}s, then data will load again.`,
      });
    } catch {
      // No toaster available (tests, early boot) — the backoff still applies.
    }
  }

  /**
   * Refresh the access token, single-flight.
   *
   * Concurrent 401s (a dashboard load fans out a dozen requests that all expire
   * together) share one refresh. Without the lock each would POST the same
   * refresh token; the first rotates it and every other one then fails, which
   * logged the user out in the middle of a successful refresh.
   */
  private refreshAccessToken(): Promise<void> {
    if (!this.refreshPromise) {
      this.refreshPromise = this._performTokenRefresh().finally(() => {
        this.refreshPromise = null;
      });
    }
    return this.refreshPromise;
  }

  private async _performTokenRefresh(): Promise<void> {
    if (!this.refreshToken) {
      throw new Error('No refresh token available');
    }

    // Add timeout for refresh token requests
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 6000); // 6 second timeout

    try {
      const response = await fetch(`${getBaseUrl()}/v1/oauth2/refreshToken`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          // The refresh must reach the same Gateway the token came from.
          ...(DYNAMIC_CONTROLLER_URL && isProduction
            ? { 'X-Controller-URL': DYNAMIC_CONTROLLER_URL }
            : {}),
        },
        // XCC expects camelCase here even though the *response* is snake_case.
        // Sending `refresh_token` returns 404 NOT_FOUND with no further hint.
        body: JSON.stringify({
          refreshToken: this.refreshToken,
        }),
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      if (response.status === 429) {
        this.enterRateLimit(response.headers.get('Retry-After'));
        throw new Error('RATE_LIMITED: Token refresh rate-limited');
      }

      if (!response.ok) {
        throw new Error('Token refresh failed');
      }

      const authResponse: AuthResponse = await response.json();
      this.accessToken = authResponse.access_token;
      this.refreshToken = authResponse.refresh_token;
      localStorage.setItem('access_token', authResponse.access_token);
      localStorage.setItem('refresh_token', authResponse.refresh_token);
    } catch (error) {
      clearTimeout(timeoutId);

      if (error instanceof Error && error.name === 'AbortError') {
        throw new Error('Token refresh timed out - please login again');
      }
      throw error;
    }
  }

  isAuthenticated(): boolean {
    // Check both in-memory token and localStorage
    const memoryToken = !!this.accessToken;
    const storageToken = !!localStorage.getItem('access_token');

    // If we have a token in storage but not in memory, reload it
    if (!memoryToken && storageToken) {
      logger.log('[Auth] Reloading tokens from localStorage into memory');
      this.accessToken = localStorage.getItem('access_token');
      this.refreshToken = localStorage.getItem('refresh_token');
      return true;
    }

    // If we have token in memory but not storage, clear memory (storage is source of truth)
    if (memoryToken && !storageToken) {
      logger.log('[Auth] Token in memory but not storage - clearing authentication');
      this.accessToken = null;
      this.refreshToken = null;
      return false;
    }

    return memoryToken && storageToken;
  }

  getAccessToken(): string | null {
    return this.accessToken;
  }

  /**
   * Exchange a controller login for an AURA identity session (httpOnly
   * cookie). Best-effort — resolves the session user, or null. The server
   * derives username and role from the controller-verified token, not from
   * anything sent here, so no identity is passed in the body.
   */
  async establishAuraSession(): Promise<{ username: string; role: string } | null> {
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.accessToken}`,
      };
      const controllerUrl = getDynamicControllerUrl();
      if (controllerUrl) headers['X-Controller-URL'] = controllerUrl;
      const resp = await fetch('/api/auth/session', {
        method: 'POST',
        credentials: 'include',
        headers,
        body: '{}',
      });
      if (!resp.ok) return null;
      const body = await resp.json();
      return body.user ?? null;
    } catch {
      return null;
    }
  }

  /**
   * SSO session mode: there is no controller token in the browser. Requests
   * carry the "aura-session" placeholder; the server swaps in its
   * service-account token for valid SSO sessions.
   */
  enableSessionMode(): void {
    this.accessToken = 'aura-session';
  }

  isSessionMode(): boolean {
    return this.accessToken === 'aura-session';
  }

  getAdminRole(): string | null {
    return localStorage.getItem('admin_role');
  }

  // Validate current session by making a test API call
  async validateSession(): Promise<boolean> {
    if (!this.isAuthenticated()) {
      return false;
    }

    try {
      // Use a lightweight endpoint to test authentication
      const response = await this.makeAuthenticatedRequest(
        '/v1/globalsettings',
        {
          method: 'GET',
        },
        4000
      ); // Short timeout for validation

      return response.ok;
    } catch (error) {
      logger.log(
        'Session validation failed:',
        error instanceof Error ? error.message : 'Unknown error'
      );

      // If the error indicates session expiration, clear authentication
      if (
        error instanceof Error &&
        (error.message.includes('Session expired') ||
          error.message.includes('Authentication required'))
      ) {
        logger.log('Clearing invalid session');
        await this.logout();
        // Notify the app about session expiration
        if (this.sessionExpiredHandler) {
          this.sessionExpiredHandler();
        }
      }

      return false;
    }
  }

  // Utility method for making requests with retry logic
  async makeRequestWithRetry<T>(
    requestFn: () => Promise<T>,
    maxRetries: number = 2,
    retryDelay: number = 1000
  ): Promise<T> {
    let lastError: Error;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return await requestFn();
      } catch (error) {
        lastError = error instanceof Error ? error : new Error('Unknown error');

        // Don't retry for authentication errors, client errors (4xx), or rate limits
        if (
          lastError.message.includes('Session expired') ||
          lastError.message.includes('Authentication required') ||
          lastError.message.includes('RATE_LIMITED') ||
          lastError.message.includes('403') ||
          lastError.message.includes('404') ||
          lastError.message.includes('422')
        ) {
          throw lastError;
        }

        // Don't retry on last attempt
        if (attempt === maxRetries) {
          break;
        }

        // Wait before retrying
        await new Promise((resolve) => setTimeout(resolve, retryDelay * (attempt + 1)));
        logger.log(`Retrying request (attempt ${attempt + 2}/${maxRetries + 1})...`);
      }
    }

    throw lastError!;
  }

  // Cancel all pending requests (useful when user logs out or navigates away)
  cancelAllRequests(): void {
    const requestCount = this.pendingRequests.size;
    if (requestCount > 0) {
      logger.log(`Canceling ${requestCount} pending request(s)`);
    }
    for (const controller of this.pendingRequests) {
      controller.abort();
    }
    this.pendingRequests.clear();
  }

  // Sites API methods with fallback endpoints
  async getSites(options?: QueryOptions): Promise<Site[]> {
    // Check cache first (skip caching if custom query options are used).
    // Scope the cache key to the active controller — otherwise a multi-controller
    // setup serves one controller's site list for all of them.
    const cacheKey = `sites:${getDynamicControllerUrl() ?? 'default'}`;
    if (!options) {
      const cached = cacheService.get<Site[]>(cacheKey);
      if (cached) {
        return cached;
      }
    }

    // Build query string from options
    const queryString = this.buildQueryString(options);

    // Extreme Platform ONE uses /v3/sites. Keep /v1/sites as a single fallback
    // for older controllers; older speculative paths were removed because they
    // 404 on every modern controller and only added console noise.
    const siteEndpoints = ['/v3/sites', '/v1/sites'];

    for (let i = 0; i < siteEndpoints.length; i++) {
      const endpoint = siteEndpoints[i] + queryString;
      try {
        const response = await this.makeAuthenticatedRequest(endpoint, {}, 10000);

        if (!response.ok) {
          if (response.status === 404) {
            logger.log(`${endpoint} not found, trying next...`);
            continue;
          }
          logger.warn(`Sites API ${endpoint} returned ${response.status}`);
          continue;
        }

        const sites = await response.json();
        // Tolerate both bare arrays and enveloped/paginated responses — some
        // controllers (e.g. Platform ONE) wrap the list under data/items/etc.
        const arr: Site[] = Array.isArray(sites)
          ? sites
          : (sites?.data ??
            sites?.items ??
            sites?.results ??
            sites?.sites ??
            sites?.siteList ??
            sites?.content ??
            []);
        logger.log(`Fetched ${arr.length} sites from ${endpoint}`);

        // A non-empty list is authoritative: cache and return it. An empty
        // result is NOT cached and falls through to the next endpoint so a
        // single empty/enveloped 200 can't hide real sites for the TTL.
        if (arr.length > 0) {
          if (!options) {
            cacheService.set(cacheKey, arr, CACHE_TTL.MEDIUM);
          }
          return arr;
        }
        logger.log(`${endpoint} returned 0 sites, trying next...`);
        continue;
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        logger.log(`Sites endpoint ${endpoint} threw: ${msg}, trying next...`);
        continue;
      }
    }

    logger.warn('All site endpoints failed');
    return [];
  }

  async getSiteById(siteId: string): Promise<Site | null> {
    try {
      // First try to get from the sites list by ID, then by name
      const sites = await this.getSites();
      const foundSite = sites.find((site) => site.id === siteId);
      if (foundSite) {
        return foundSite;
      }
      // Fallback: try matching by name (in case caller passed a name instead of ID)
      const foundByName = sites.find(
        (site) =>
          (site.name && site.name.toLowerCase() === siteId.toLowerCase()) ||
          (site.siteName && site.siteName.toLowerCase() === siteId.toLowerCase())
      );
      if (foundByName) {
        return foundByName;
      }

      // Not in list — try /v3 single-site lookup (current platform endpoint).
      // XIQ composite keys (`xiq:<siteGroupId>:<locationId>`) and system-site
      // sentinels are never Campus Controller site ids, so this lookup can only
      // 422. Skip it for them (the controller sites list above already had the
      // final say for any real id).
      if (!siteId.startsWith('xiq:') && !isSystemSiteKey(siteId)) {
        try {
          const response = await this.makeAuthenticatedRequest(`/v3/sites/${siteId}`, {}, 5000);
          if (response.ok) return await response.json();
        } catch (error) {
          logger.log(
            `Single-site lookup failed for ${siteId}: ${error instanceof Error ? error.message : String(error)}`
          );
        }
      }

      return null;
    } catch (error) {
      logger.warn(`Failed to find site with ID ${siteId}:`, error);
      return null;
    }
  }

  // Services API method - simple version to avoid recursion
  async getServices(): Promise<Service[]> {
    try {
      const response = await this.makeAuthenticatedRequest('/v1/services', {}, 8000);

      if (!response.ok) {
        logger.warn(`Services API returned status ${response.status}: ${response.statusText}`);
        return [];
      }

      const services = await response.json();

      if (services && Array.isArray(services)) {
        logger.log(`Successfully fetched ${services.length} services`);
        return services;
      } else {
        logger.warn('Invalid services response format');
        return [];
      }
    } catch (error) {
      logger.warn('Failed to load services:', error);
      return [];
    }
  }

  // Roles API method - uses /v3/roles endpoint (network policy roles)
  async getRoles(): Promise<Role[]> {
    // Check cache first - roles rarely change, cache for 30 minutes
    const cacheKey = controllerScopedKey('roles');
    const cached = cacheService.get<Role[]>(cacheKey);
    if (cached) {
      logger.log(`✓ Returned ${cached.length} roles from cache`);
      return cached;
    }

    try {
      const response = await this.makeAuthenticatedRequest('/v3/roles', {}, 8000);

      if (!response.ok) {
        logger.warn(`Failed to fetch roles: ${response.status} ${response.statusText}`);
        return [];
      }

      const data = await response.json();

      if (Array.isArray(data)) {
        logger.log(`✓ Successfully loaded ${data.length} network roles from /v3/roles`);
        // Cache for 30 minutes
        cacheService.set(cacheKey, data, CACHE_TTL.VERY_LONG);
        return data;
      } else {
        logger.warn('Roles response is not an array:', data);
        return [];
      }
    } catch (error) {
      logger.error('Error fetching roles:', error);
      return [];
    }
  }

  // Get role name to ID mapping
  async getRoleNameToIdMap(): Promise<Record<string, string>> {
    try {
      const response = await this.makeAuthenticatedRequest('/v3/roles/nametoidmap', {}, 8000);

      if (!response.ok) {
        logger.warn(`Failed to fetch role name map: ${response.status} ${response.statusText}`);
        return {};
      }

      const data = await response.json();
      logger.log(`✓ Successfully loaded role name to ID mapping`);
      return data;
    } catch (error) {
      logger.error('Error fetching role name map:', error);
      return {};
    }
  }

  // Set a callback function to handle session expiration
  setSessionExpiredHandler(handler: () => void): void {
    this.sessionExpiredHandler = handler;
  }

  // Developer mode API logging methods
  subscribeToApiLogs(callback: (log: ApiCallLog) => void): () => void {
    this.apiLogSubscribers.add(callback);
    // Return unsubscribe function
    return () => {
      this.apiLogSubscribers.delete(callback);
    };
  }

  /**
   * Turn full response-body capture in the API log on or off.
   *
   * The developer API panel enables this while it is mounted. Leaving it off is
   * what keeps a hidden diagnostic from costing an extra read+parse of every
   * payload on the main thread.
   */
  setApiLogBodyCapture(enabled: boolean): void {
    this.captureApiLogBodies = enabled;
  }

  getApiLogs(): ApiCallLog[] {
    return [...this.apiCallLogs];
  }

  clearApiLogs(): void {
    this.apiCallLogs = [];
    this.notifyLogSubscribers();
  }

  private notifyLogSubscribers(): void {
    // Notify all subscribers with the current log state
    this.apiLogSubscribers.forEach((callback) => {
      // Send a dummy update to trigger re-render
      if (this.apiCallLogs.length > 0) {
        callback(this.apiCallLogs[this.apiCallLogs.length - 1]);
      }
    });
  }

  private addApiLog(log: ApiCallLog): void {
    this.apiCallLogs.push(log);

    // Keep only the last maxLogs entries
    if (this.apiCallLogs.length > this.maxLogs) {
      this.apiCallLogs.shift();
    }

    // Notify all subscribers
    this.apiLogSubscribers.forEach((callback) => callback(log));
  }

  private updateApiLog(id: number, updates: Partial<ApiCallLog>): void {
    const log = this.apiCallLogs.find((l) => l.id === id);
    if (log) {
      Object.assign(log, updates);
      // Notify subscribers
      this.apiLogSubscribers.forEach((callback) => callback(log));
    }
  }

  private safeParseJSON(text: any): any {
    if (typeof text !== 'string') {
      return text;
    }
    try {
      return JSON.parse(text);
    } catch (e) {
      return text;
    }
  }

  private truncateResponseBody(body: any): any {
    if (!body) return body;

    const stringified = JSON.stringify(body);
    // Limit response body to 50KB to avoid memory issues
    if (stringified.length > 50000) {
      return {
        _truncated: true,
        _originalSize: stringified.length,
        _preview: stringified.substring(0, 50000) + '...',
      };
    }
    return body;
  }

  // Test basic connectivity to Extreme Platform ONE
  // Access Points API methods
  async getAccessPoints(options?: QueryOptions): Promise<AccessPoint[]> {
    return this.makeRequestWithRetry(async () => {
      // Use /v1/aps/query instead of /v1/aps to get status information
      // Using GET method (not POST) to retrieve all APs with full details
      const queryString = this.buildQueryString(options);
      // The Gateway answers this in 0.02s idle and up to ~13s under load; the 6s
      // default turned a busy Gateway into an empty AP list.
      const response = await this.makeAuthenticatedRequest(
        '/v1/aps/query' + queryString,
        {},
        READ_TIMEOUT_MS
      );
      if (!response.ok) {
        throw new Error(`Failed to fetch access points: ${response.status}`);
      }
      const result = await response.json();
      return Array.isArray(result)
        ? result
        : result?.aps || result?.data || result?.accessPoints || [];
    });
  }

  async getAPQueryColumns(): Promise<APQueryColumn[]> {
    // Check cache first
    const cacheKey = controllerScopedKey('ap-query-columns');
    const cached = cacheService.get<APQueryColumn[]>(cacheKey);
    if (cached) {
      return cached;
    }

    try {
      const response = await this.makeAuthenticatedRequest('/v1/aps/query/columns');
      if (!response.ok) {
        throw new Error(`Failed to fetch AP query columns: ${response.status}`);
      }
      const data = await response.json();
      const columns = Array.isArray(data) ? data : [];

      // Cache for 10 minutes (columns rarely change)
      if (columns.length > 0) {
        cacheService.set(cacheKey, columns, CACHE_TTL.LONG);
      }

      return columns;
    } catch (error) {
      return [];
    }
  }

  async getAccessPointDetails(serialNumber: string): Promise<APDetails> {
    const response = await this.makeAuthenticatedRequest(
      `/v1/aps/${encodeURIComponent(serialNumber)}`
    );
    if (!response.ok) {
      throw new Error(`Failed to fetch AP details: ${response.status} ${response.statusText}`);
    }
    const data = await response.json();
    return data;
  }

  async getAccessPointStations(serialNumber: string): Promise<APStation[]> {
    const response = await this.makeAuthenticatedRequest(
      `/v1/aps/${encodeURIComponent(serialNumber)}/stations`
    );
    if (!response.ok) {
      throw new Error(`Failed to fetch AP stations: ${response.status} ${response.statusText}`);
    }
    const data = await response.json();
    return normalizeStationRates(Array.isArray(data) ? data : []);
  }

  /**
   * Fetch AP events/alarms for a specific access point
   * @param serialNumber - AP serial number
   * @param duration - Duration in days (default: 14)
   * @returns Array of alarm categories with nested alarm types and alarms
   *
   * NOTE: /v1/aps/{serial}/alarms is NOT in the Swagger catalog.
   * The Swagger-documented alternative is GET /v1/aps/{serial}/report (widgetList-based).
   * We attempt the alarms endpoint first (works on many XCA builds) and silently fall back
   * to an empty array if not available — the AP Detail page handles empty events gracefully.
   */
  async getAccessPointEvents(
    serialNumber: string,
    duration: number = 14
  ): Promise<APAlarmCategory[]> {
    const endTime = Date.now();
    const startTime = endTime - duration * 24 * 60 * 60 * 1000;
    const noCache = Date.now();

    const endpoint = `/v1/aps/${encodeURIComponent(serialNumber)}/alarms?startTime=${startTime}&endTime=${endTime}&noCache=${noCache}`;

    logger.log(
      `[API] Fetching AP events for ${serialNumber} (${duration}D) via non-Swagger /alarms endpoint`
    );

    try {
      const response = await this.makeAuthenticatedRequest(endpoint);
      if (!response.ok) {
        logger.warn(
          `[API] AP alarms endpoint returned ${response.status} for ${serialNumber} — endpoint may not exist on this controller build`
        );
        return [];
      }

      const data = await response.json();
      logger.log(`[API] ✓ Fetched AP events for ${serialNumber}`);

      return Array.isArray(data) ? data : [];
    } catch (error) {
      logger.warn(`[API] AP alarms endpoint unavailable for ${serialNumber}: ${error}`);
      return [];
    }
  }

  /**
   * Get flattened list of AP events from the nested category/alarmType structure
   * Useful for displaying events in a timeline
   */
  flattenAPEvents(categories: APAlarmCategory[]): APAlarm[] {
    const events: APAlarm[] = [];

    for (const category of categories) {
      for (const alarmType of category.alarmTypes) {
        for (const alarm of alarmType.alarms) {
          events.push(alarm);
        }
      }
    }

    // Sort by timestamp descending (most recent first)
    return events.sort((a, b) => b.ts - a.ts);
  }

  /**
   * The report durations the controller's `/v1/report/{stations,aps}` actually
   * serves. Probed against the live Gateway on 2026-09-01: `3H`, `3D` and `14D`
   * answer 200 in about a second for every station, AP and widget; every other
   * token — `15M`, `30M`, `1H`, `24H`, `7D`, `1D`, `12H`, … — burns ~31 seconds
   * and returns `500 {"errorMessage": "Exception: null"}`. It is an enum, not a
   * free-form window.
   */
  private static readonly SERVABLE_REPORT_DURATIONS = ['3H', '3D', '14D'] as const;

  private static readonly REPORT_DURATION_MS: Record<string, number> = {
    '15M': 15 * 60_000,
    '30M': 30 * 60_000,
    '1H': 60 * 60_000,
    '3H': 3 * 3_600_000,
    '12H': 12 * 3_600_000,
    '24H': 24 * 3_600_000,
    '3D': 3 * 86_400_000,
    '7D': 7 * 86_400_000,
    '14D': 14 * 86_400_000,
  };

  /**
   * Map a requested window onto the controller's duration enum: the smallest
   * servable token that covers it, plus the window to trim the response back
   * to. Asking for `24H` directly would stall 31s and fail; asking for `3D`
   * and keeping the last 24 hours answers the same question in a second.
   */
  private resolveReportDuration(requested: string): { token: string; trimToMs: number | null } {
    const up = requested.toUpperCase();
    const servable = ApiService.SERVABLE_REPORT_DURATIONS as readonly string[];
    if (servable.includes(up)) return { token: up, trimToMs: null };
    const wantMs = ApiService.REPORT_DURATION_MS[up];
    if (!wantMs) return { token: '3H', trimToMs: null };
    const token = servable.find((t) => ApiService.REPORT_DURATION_MS[t] >= wantMs) ?? '14D';
    return { token, trimToMs: wantMs };
  }

  /**
   * Trim every timeseries in a report response to the requested window, in
   * place. Walks for `values: [{timestamp(ms), …}]` arrays wherever they sit,
   * so both station and AP report shapes are covered. Aggregate widgets (e.g.
   * topAppGroupsByThroughputReport's name/value pairs) carry no timestamps and
   * pass through — a slightly wider aggregate beats an error page, and the
   * timeseries the charts draw stay exact.
   */
  private trimReportToWindow(node: unknown, cutoffMs: number): void {
    if (Array.isArray(node)) {
      for (const item of node) this.trimReportToWindow(item, cutoffMs);
      return;
    }
    if (node && typeof node === 'object') {
      const record = node as Record<string, unknown>;
      for (const key of Object.keys(record)) {
        const value = record[key];
        if (
          key === 'values' &&
          Array.isArray(value) &&
          value.length > 0 &&
          typeof (value[0] as { timestamp?: unknown })?.timestamp === 'number'
        ) {
          record[key] = (value as Array<{ timestamp: number }>).filter(
            (point) => point.timestamp >= cutoffMs
          );
        } else {
          this.trimReportToWindow(value, cutoffMs);
        }
      }
    }
  }

  /**
   * Which report API this Gateway speaks, learned on first use.
   *
   * 11.01 removed `GET /v1/report/{aps,stations}/{id}?widgetList=…` (404 for
   * every id) and replaced it with `PUT /v1/{aps,stations}/{id}/report`, a JSON
   * body `{widgets:[{id, filters?}], duration}` whose duration is the enum
   * `D_3h | D_3d | D_14d`. Traced from the Gateway's own UI (ReportData factory)
   * and measured on the lab box 2026-12-03: 0.4 s for all seven AP widgets over
   * 3 days, same response shape as the old endpoint. 10.x only has the GET form.
   */
  private reportApiStyle: 'put' | 'legacy' | null = null;

  private static readonly REPORT_DURATION_ENUM: Record<string, string> = {
    '3H': 'D_3h',
    '3D': 'D_3d',
    '14D': 'D_14d',
  };

  /** Widgets the legacy API accepted that the 11.01 enum rejects with a 422. */
  private static readonly PUT_UNSUPPORTED_WIDGETS = new Set(['apQoE']);

  /**
   * Fetch a per-entity report (AP or station) from whichever report API the
   * Gateway speaks. `widgets` use the legacy `id|filter` notation.
   */
  private async fetchEntityReport(
    entity: 'aps' | 'stations' | 'sites',
    id: string | null,
    widgets: string[],
    token: string,
    resolution: number,
    timeoutMs: number = 30000
  ): Promise<Response> {
    // `id === null` is the org-wide site report: PUT /v3/sites/report on 11.01
    // (there is no /v1 form), GET /v1/report/sites before it.
    const encodedId = id === null ? null : encodeURIComponent(id);
    const putPath = encodedId === null ? `/v3/${entity}/report` : `/v1/${entity}/${encodedId}/report`;
    const legacyPath = encodedId === null ? `/v1/report/${entity}` : `/v1/report/${entity}/${encodedId}`;

    if (this.reportApiStyle !== 'legacy') {
      const body = {
        widgets: widgets
          .filter((w) => !ApiService.PUT_UNSUPPORTED_WIDGETS.has(w.split('|')[0]))
          .map((w) => {
            const [widgetId, filter] = w.split('|');
            return filter && filter !== 'lg'
              ? { id: widgetId, filters: [filter.toLowerCase() === 'all' ? 'All' : `Filter_${filter}`] }
              : { id: widgetId };
          }),
        duration: ApiService.REPORT_DURATION_ENUM[token] ?? 'D_3h',
      };
      const response = await this.makeAuthenticatedRequest(
        putPath,
        { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
        timeoutMs
      );
      // 404/405 = a pre-11.01 Gateway without the PUT form; anything else is a
      // real answer (or a real failure) from the new API.
      if (response.status !== 404 && response.status !== 405) {
        if (response.ok) this.reportApiStyle = 'put';
        return response;
      }
      this.reportApiStyle = 'legacy';
    }

    const widgetList = encodeURIComponent(widgets.join(','));
    return this.makeAuthenticatedRequest(
      `${legacyPath}?noCache=${Date.now()}&duration=${token}&resolution=${resolution}&widgetList=${widgetList}`,
      {},
      timeoutMs
    );
  }

  /**
   * Get AP Insights data including throughput, power, clients, channel utilization, etc.
   * Endpoint: PUT /v1/aps/{serialNumber}/report (11.01+), GET /v1/report/aps/{serialNumber} (10.x)
   * @param serialNumber AP serial number
   * @param duration Duration string (3H, 24H, 7D, 30D)
   * @param resolution Data resolution in minutes (15 for 3H, 60 for 24H, etc.)
   */
  async getAccessPointInsights(
    serialNumber: string,
    duration: string = '3H',
    resolution: number = 15
  ): Promise<APInsightsResponse> {
    // Widget list for default view
    const widgets = [
      'throughputReport|all',
      'apPowerConsumptionTimeseries',
      'countOfUniqueUsersReport|all',
      'baseliningAPRss',
      'channelUtilization5',
      'channelUtilization2_4',
      'noisePerRadio|all',
      'apQoE',
    ];

    const { token, trimToMs } = this.resolveReportDuration(duration);

    logger.log('[API] Fetching AP insights:', { serialNumber, duration, token, resolution });

    try {
      // Multi-widget reports are the slowest reads the controller serves —
      // the 6s default timeout aborts them on a busy box. 30s matches the
      // other heavy report endpoints in this file.
      const response = await this.fetchEntityReport('aps', serialNumber, widgets, token, resolution);
      if (!response.ok) {
        throw new Error(`Failed to fetch AP insights: ${response.status} ${response.statusText}`);
      }
      const data = await response.json();
      if (trimToMs !== null) this.trimReportToWindow(data, Date.now() - trimToMs);
      logger.log('[API] AP insights data received');
      return data;
    } catch (error) {
      logger.error('[API] Error fetching AP insights:', error);
      throw error;
    }
  }

  /**
   * Get Client Insights data including throughput, RF quality, app groups, etc.
   * Endpoint: PUT /v1/stations/{macAddress}/report (11.01+), GET /v1/report/stations/{macAddress} (10.x)
   * @param macAddress Client MAC address
   * @param duration Duration string (3H, 24H, 7D, 30D)
   * @param resolution Data resolution in minutes (15 for 3H, 60 for 24H, etc.)
   * @param mode 'default', 'expert', 'troubleshoot', or 'all'
   */
  async getClientInsights(
    macAddress: string,
    duration: string = '3H',
    resolution: number = 15,
    mode: 'default' | 'expert' | 'troubleshoot' | 'all' = 'all'
  ): Promise<ClientInsightsResponse> {
    // Default view widgets
    const defaultWidgets = [
      'throughputReport|all',
      'rfQuality|all',
      'topAppGroupsByThroughputReport',
      'appGroupsThroughputDetails',
    ];

    // Expert view widgets
    const expertWidgets = [
      'baseliningRFQI',
      'baseliningWirelessRTT',
      'baseliningNetworkRTT',
      'baseliningRss',
      'baseliningRxRate',
      'baseliningTxRate',
    ];

    // Troubleshoot view widgets
    const troubleshootWidgets = ['rfQuality|all', 'baseliningRFQI', 'muEvent', 'dlRetries'];

    let widgets: string[];
    if (mode === 'default') {
      widgets = defaultWidgets;
    } else if (mode === 'expert') {
      widgets = expertWidgets;
    } else if (mode === 'troubleshoot') {
      widgets = troubleshootWidgets;
    } else {
      // 'all' mode - combine all unique widgets
      const allWidgets = new Set([...defaultWidgets, ...expertWidgets, ...troubleshootWidgets]);
      widgets = Array.from(allWidgets);
    }

    const { token, trimToMs } = this.resolveReportDuration(duration);

    logger.log('[API] Fetching Client insights:', {
      macAddress,
      duration,
      token,
      resolution,
      mode,
    });

    try {
      // 'all' mode asks for 11 widgets in one report — far too slow for the 6s
      // default timeout on a busy controller. 30s matches the other heavy
      // report endpoints in this file.
      const response = await this.fetchEntityReport('stations', macAddress, widgets, token, resolution);
      if (!response.ok) {
        throw new Error(
          `Failed to fetch Client insights: ${response.status} ${response.statusText}`
        );
      }
      const data = await response.json();
      if (trimToMs !== null) this.trimReportToWindow(data, Date.now() - trimToMs);
      logger.log('[API] Client insights data received');
      return data;
    } catch (error) {
      logger.error('[API] Error fetching Client insights:', error);
      throw error;
    }
  }

  async updateAccessPoint(serialNumber: string, config: Partial<APDetails>): Promise<APDetails> {
    const response = await this.makeAuthenticatedRequest(
      `/v1/aps/${encodeURIComponent(serialNumber)}`,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(config),
      }
    );
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(
        `Failed to update AP: ${response.status} ${response.statusText} - ${errorText}`
      );
    }
    return await response.json();
  }

  // Stations/Clients API methods

  /**
   * Every associated client on the Gateway, read the fast way.
   *
   * Measured on the lab Gateway 2026-10-08, same 32 clients, back to back:
   *   GET /v1/stations                  16-30 s
   *   GET /v3/sites/{id}/stations x 7    0.07-0.10 s in total
   * Same values (rss, byte counters, status, siteId, AP), and the per-site rows
   * carry a superset of fields except `deviceFamily`. The global read is the
   * slowest thing AURA asks the Gateway for, and it sat on the critical path of
   * every dashboard and of Operational Insights.
   *
   * Falls back to `/v1/stations` whenever the per-site read might be
   * incomplete: an AP with no site (its clients belong to no site list), a
   * failed site read, or an estate too large for a bounded fan-out.
   */
  async fetchEstateStations(): Promise<Station[]> {
    // Rates leave here in bps whatever unit the Gateway build uses (11.01 = kbps).
    const viaSites = await this.stationsBySite().catch(() => null);
    if (viaSites) return normalizeStationRates(viaSites);
    const response = await this.makeAuthenticatedRequest('/v1/stations', {}, 30000);
    if (!response.ok) {
      throw new Error(`Failed to fetch stations: ${response.status} ${response.statusText}`);
    }
    const data = await response.json();
    return normalizeStationRates(
      Array.isArray(data) ? data : data?.stations || data?.clients || data?.data || []
    );
  }

  private async stationsBySite(): Promise<Station[] | null> {
    const MAX_SITES = 50;
    const CONCURRENCY = 6;
    const [sites, aps] = await Promise.all([this.getSites(), this.getAccessPoints()]);
    const ids = (sites || [])
      .map(
        (site) =>
          (site as { id?: string; siteId?: string }).id ?? (site as { siteId?: string }).siteId
      )
      .filter((id): id is string => Boolean(id));
    if (ids.length === 0 || ids.length > MAX_SITES) return null;
    if ((aps || []).some((ap) => !ap.hostSite)) return null;

    const rows: Station[][] = new Array(ids.length);
    let next = 0;
    let failed = false;
    const worker = async () => {
      while (!failed && next < ids.length) {
        const index = next++;
        const response = await this.makeAuthenticatedRequest(
          `/v3/sites/${encodeURIComponent(ids[index])}/stations`,
          {},
          READ_TIMEOUT_MS
        );
        if (!response.ok) {
          failed = true;
          return;
        }
        const data = await response.json();
        rows[index] = Array.isArray(data) ? data : data?.stations || data?.data || [];
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, ids.length) }, worker));
    if (failed) return null;

    // A client roaming between two sites' APs mid-read must be counted once.
    const byMac = new Map<string, Station>();
    for (const station of rows.flat()) {
      const mac = (station as { macAddress?: string }).macAddress;
      byMac.set(mac ?? `${byMac.size}`, station);
    }
    return [...byMac.values()];
  }

  async getAllStations(options?: QueryOptions): Promise<Station[]> {
    try {
      if (!options) return await this.fetchEstateStations();
      return await this.makeRequestWithRetry(async () => {
        const queryString = this.buildQueryString(options);
        // /v1/stations returns the controller's FULL station collection — there
        // is no pagination (see the AURA scale constraint: 100K APs, thousands
        // of sites). On a live controller this routinely runs past the 6s
        // default: it was measured at 8.5s here, well within normal variance.
        // `/stations` is classified as an analytics endpoint, so a timeout is
        // swallowed as SUPPRESSED_ANALYTICS_ERROR below and silently returned
        // as an empty array — which is exactly why Operational Insights (SLE
        // dashboard) showed "No data" for every station-derived metric while
        // AP-derived ones (Capacity, AP Health) still populated: real client
        // data existed, the fetch just never got the chance to return it. 30s
        // matches the other heavy, unpaginated report endpoints in this file.
        const response = await this.makeAuthenticatedRequest(
          '/v1/stations' + queryString,
          {},
          30000
        );
        if (!response.ok) {
          throw new Error(`Failed to fetch stations: ${response.status} ${response.statusText}`);
        }
        const data = await response.json();
        return normalizeStationRates(Array.isArray(data) ? data : []);
      });
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message.includes('SUPPRESSED_ANALYTICS_ERROR') ||
          error.message.includes('SUPPRESSED_NON_CRITICAL_ERROR'))
      ) {
        // Return empty array for suppressed errors instead of throwing
        logger.log('Returning empty stations array for suppressed endpoint');
        return [];
      }
      throw error;
    }
  }

  // Alias for getAllStations to maintain compatibility
  async getStations(options?: QueryOptions): Promise<Station[]> {
    return this.getAllStations(options);
  }

  // Get stations with proper site correlation from access points
  async getStationsWithSiteCorrelation(): Promise<Station[]> {
    try {
      logger.log('Fetching stations with site correlation...');

      // Fetch stations, access points, and services in parallel.
      // Services are needed to resolve serviceId -> SSID/network name; tolerated to fail.
      const [stations, accessPoints, services] = await Promise.all([
        this.getAllStations(),
        this.getAccessPoints(),
        this.getServices().catch((err) => {
          logger.warn('Failed to load services for network correlation:', err);
          return [] as Service[];
        }),
      ]);

      // Create a map of AP serial numbers to their site information
      const apSiteMap = new Map<string, string>();
      accessPoints.forEach((ap) => {
        if (ap.serialNumber && ap.hostSite) {
          apSiteMap.set(ap.serialNumber, ap.hostSite);
        }
      });

      // Map serviceId -> { ssid, networkName } for station network correlation
      const serviceMap = new Map<string, { ssid?: string; networkName?: string }>();
      services.forEach((svc) => {
        if (svc.id) {
          serviceMap.set(svc.id, {
            ssid: svc.ssid,
            networkName: svc.serviceName || svc.name || svc.ssid,
          });
        }
      });

      logger.log(`Found ${accessPoints.length} access points with site mappings`);
      logger.log(`Found ${services.length} services for network correlation`);
      logger.log(`Processing ${stations.length} stations for site correlation`);

      // Correlate stations with their sites and networks
      const stationsWithSites = stations.map((station) => {
        const stationAny = station as any;

        // Try multiple fields for AP serial number correlation
        const apSerial =
          station.apSerial ||
          station.apSerialNumber ||
          station.accessPointSerialNumber ||
          station.apSerial;

        let correlatedSiteName = station.siteName; // Keep existing if available

        // If we have an AP serial and can find the site, use that
        if (apSerial && apSiteMap.has(apSerial)) {
          correlatedSiteName = apSiteMap.get(apSerial);
        }

        // Resolve network/SSID from serviceId when the station record didn't include them.
        const serviceId = station.serviceId || stationAny.svcId;
        const svc = serviceId ? serviceMap.get(serviceId) : undefined;
        const resolvedSsid = station.ssid || stationAny.essid || svc?.ssid;
        const resolvedNetwork =
          station.network ||
          station.networkName ||
          station.serviceName ||
          station.profileName ||
          svc?.networkName ||
          svc?.ssid;

        // Return the station with updated site information
        return {
          ...station,
          siteName: correlatedSiteName,
          ssid: resolvedSsid,
          network: resolvedNetwork,
          serviceName: station.serviceName || svc?.networkName,
          // Also store the correlated site in a separate field for reference
          correlatedSite: correlatedSiteName,
          // Add debugging info
          correlationSource:
            apSerial && apSiteMap.has(apSerial) ? 'AP-correlation' : 'original-data',
        };
      });

      const correlatedCount = stationsWithSites.filter(
        (s) => s.correlationSource === 'AP-correlation'
      ).length;
      logger.log(`Successfully correlated ${correlatedCount} stations with sites via AP mapping`);

      return stationsWithSites;
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message.includes('SUPPRESSED_ANALYTICS_ERROR') ||
          error.message.includes('SUPPRESSED_NON_CRITICAL_ERROR'))
      ) {
        logger.log('Returning empty stations array for suppressed endpoint');
        return [];
      }

      // If correlation fails, fall back to regular stations
      logger.warn('Site correlation failed, falling back to regular station data:', error);
      return this.getAllStations();
    }
  }

  // Get specific station by MAC address
  async getStation(macAddress: string): Promise<Station> {
    try {
      // First try to get a specific station endpoint (if it exists)
      try {
        const response = await this.makeAuthenticatedRequest(
          `/v1/stations/${encodeURIComponent(macAddress)}`
        );
        if (response.ok) {
          return await response.json();
        }
      } catch (error) {
        // If specific endpoint doesn't exist, fall back to filtering all stations
        logger.log('Specific station endpoint not available, searching in all stations');
      }

      // Fallback: get all stations and filter for the specific MAC address
      const allStations = await this.getAllStations();
      const station = allStations.find(
        (s) => s.macAddress?.toLowerCase() === macAddress.toLowerCase()
      );

      if (!station) {
        throw new Error(`Station with MAC address ${macAddress} not found`);
      }

      return station;
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message.includes('SUPPRESSED_ANALYTICS_ERROR') ||
          error.message.includes('SUPPRESSED_NON_CRITICAL_ERROR'))
      ) {
        // Return a default station object for suppressed errors
        logger.log('Returning default station object for suppressed endpoint');
        return {
          macAddress,
          status: 'Unknown',
          hostName: 'Unknown',
          deviceType: 'Unknown',
        };
      }
      throw error;
    }
  }

  // Station management methods
  async disassociateStations(macAddresses: string[]): Promise<void> {
    const response = await this.makeAuthenticatedRequest('/v1/stations/disassociate', {
      method: 'POST',
      body: JSON.stringify({ macAddresses }),
    });
    if (!response.ok) {
      throw new Error(`Failed to disassociate stations: ${response.status} ${response.statusText}`);
    }
  }

  // Note: getSites() method is defined earlier in the file with comprehensive endpoint fallback logic

  // Note: createSite() method is defined later in the file with comprehensive error handling

  // Update an existing site
  async updateSite(siteId: string, siteData: Partial<Site>): Promise<Site> {
    const response = await this.makeAuthenticatedRequest(
      `/v3/sites/${encodeURIComponent(siteId)}`,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(siteData),
      }
    );
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(
        `Failed to update site: ${response.status} ${response.statusText} - ${errorText}`
      );
    }
    return await response.json();
  }

  // Delete a site
  async deleteSite(siteId: string): Promise<void> {
    const response = await this.makeAuthenticatedRequest(
      `/v3/sites/${encodeURIComponent(siteId)}`,
      {
        method: 'DELETE',
      }
    );
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(
        `Failed to delete site: ${response.status} ${response.statusText} - ${errorText}`
      );
    }
  }

  // Get access points filtered by site
  async getAccessPointsBySite(siteId?: string): Promise<AccessPoint[]> {
    if (!siteId || siteId === 'all') {
      return this.getAccessPoints();
    }

    // Not wrapped in makeRequestWithRetry: getAccessPoints already retries, and
    // nesting the two turned one failing Gateway call into up to nine.
    const filterBySite = async (): Promise<AccessPoint[]> => {
      // First get the site name from the site ID
      const site = await this.getSiteById(siteId);
      const siteName = site?.name || site?.siteName || null;

      // Get all APs
      const allAPs = await this.getAccessPoints();

      logger.log(
        `Filtering ${allAPs.length} access points for site ID: ${siteId}, site name: ${siteName}`
      );

      // Filter APs by matching hostSite against the site name OR site ID
      const filteredAPs = allAPs.filter((ap) => {
        // Primary matching: hostSite field contains the site name (e.g., "Production Site", "LAB Remote Site")
        if (siteName && ap.hostSite) {
          const hostSiteMatch = String(ap.hostSite).trim().toLowerCase() === siteName.toLowerCase();
          if (hostSiteMatch) {
            return true;
          }
        }

        // Fallback: try matching against site ID or other location fields
        const locationFields = [
          ap.location,
          ap.locationName,
          ap.apLocation,
          ap.ap_location,
          ap.site,
          ap.siteId,
          ap.siteName,
          ap.site_name,
          ap.campus,
          ap.building,
          ap.place,
          ap.area,
          ap.zone,
        ];

        // Try to match any of the location/site fields with the provided siteId
        const matches = locationFields.some((field) => {
          if (!field) return false;
          const fieldStr = String(field).trim();
          const siteIdStr = String(siteId).trim();
          return fieldStr === siteIdStr || fieldStr.toLowerCase() === siteIdStr.toLowerCase();
        });

        return matches;
      });

      logger.log(`Found ${filteredAPs.length} access points for site ${siteId} (${siteName})`);

      // If no APs found with site filtering, log the available location/site values for debugging
      if (filteredAPs.length === 0 && allAPs.length > 0) {
        logger.log('No APs found for site. Available location/site values in APs:');
        allAPs.slice(0, 5).forEach((ap) => {
          logger.log(`AP ${ap.serialNumber}:`, {
            hostSite: ap.hostSite,
            location: ap.location,
            locationName: ap.locationName,
            site: ap.site,
            siteId: ap.siteId,
            siteName: ap.siteName,
            campus: ap.campus,
            building: ap.building,
            allLocationFields: Object.keys(ap)
              .filter(
                (key) =>
                  key.toLowerCase().includes('site') ||
                  key.toLowerCase().includes('location') ||
                  key.toLowerCase().includes('campus') ||
                  key.toLowerCase().includes('building') ||
                  key.toLowerCase().includes('place') ||
                  key.toLowerCase().includes('area') ||
                  key.toLowerCase().includes('zone') ||
                  key.toLowerCase().includes('host')
              )
              .map((key) => `${key}: ${ap[key]}`),
          });
        });
      }

      return filteredAPs;
    };
    return filterBySite();
  }

  async reauthenticateStation(macAddress: string): Promise<void> {
    const response = await this.makeAuthenticatedRequest(
      `/v1/stations/${encodeURIComponent(macAddress)}/reauthenticate`,
      {
        method: 'POST',
      }
    );
    if (!response.ok) {
      throw new Error(
        `Failed to reauthenticate station: ${response.status} ${response.statusText}`
      );
    }
  }

  // Note: getServices() method is defined earlier in the file with better error handling

  async getServiceById(serviceId: string): Promise<Service> {
    const response = await this.makeAuthenticatedRequest(
      `/v1/services/${encodeURIComponent(serviceId)}`
    );
    if (!response.ok) {
      throw new Error(`Failed to fetch service: ${response.status} ${response.statusText}`);
    }
    return await response.json();
  }

  async updateService(serviceId: string, serviceData: Partial<Service>): Promise<Service> {
    const response = await this.makeAuthenticatedRequest(
      `/v1/services/${encodeURIComponent(serviceId)}`,
      {
        method: 'PUT',
        body: JSON.stringify(serviceData),
      }
    );

    if (!response.ok) {
      let errorMessage = `Failed to update service: ${response.status} ${response.statusText}`;
      let errorDetails = '';
      let fullErrorResponse = '';

      try {
        const errorResponse = await response.text();
        fullErrorResponse = errorResponse;

        // Try to parse structured error response
        if (errorResponse) {
          try {
            const errorData = JSON.parse(errorResponse);

            if (
              errorData.errors &&
              Array.isArray(errorData.errors) &&
              errorData.errors.length > 0
            ) {
              const firstError = errorData.errors[0];
              errorMessage = firstError.errorMessage || firstError.message || errorMessage;
              errorDetails = firstError.details || firstError.resource || firstError.field || '';

              // Log all error details for debugging
              logger.error('Detailed error info:', {
                errorMessage: firstError.errorMessage,
                message: firstError.message,
                details: firstError.details,
                resource: firstError.resource,
                field: firstError.field,
                code: firstError.code,
                fullError: firstError,
              });
            } else if (errorData.message) {
              errorMessage = errorData.message;
            } else if (errorData.error) {
              errorMessage =
                typeof errorData.error === 'string'
                  ? errorData.error
                  : JSON.stringify(errorData.error);
            }

            // Include any validation errors
            if (errorData.validationErrors) {
              errorDetails += ` Validation errors: ${JSON.stringify(errorData.validationErrors)}`;
            }
          } catch (parseError) {
            logger.error('Failed to parse error response as JSON:', parseError);
            // If parsing fails, use the raw error text if it's reasonable length
            if (errorResponse.length > 0 && errorResponse.length < 1000) {
              errorDetails = errorResponse;
            }
          }
        }

        // Add specific guidance for different error codes
        if (response.status === 422) {
          errorMessage += ' - Validation failed';
          if (errorDetails) {
            errorMessage += `: ${errorDetails}`;
          } else if (fullErrorResponse) {
            errorMessage += `. Server response: ${fullErrorResponse.substring(0, 200)}${fullErrorResponse.length > 200 ? '...' : ''}`;
          } else {
            errorMessage += '. Check that all field values are valid and within acceptable ranges.';
          }
        } else if (response.status === 400) {
          errorMessage += ' - Bad request. Check the request format and required fields.';
        } else if (response.status === 403) {
          errorMessage += ' - Access denied. You may not have permission to update this service.';
        } else if (response.status === 404) {
          errorMessage += ' - Service not found. The service may have been deleted.';
        }
      } catch (textError) {
        logger.error('Error reading response text:', textError);
        errorMessage += ` (Unable to read error details: ${textError instanceof Error ? textError.message : String(textError)})`;
      }

      throw new Error(errorMessage);
    }

    const result = await response.json();
    logger.log('Service updated successfully:', result);
    return result;
  }

  async createService(serviceData: Partial<Service>): Promise<Service> {
    logger.log('Creating service:', serviceData);
    logger.log('Service payload JSON:', JSON.stringify(serviceData, null, 2));

    const response = await this.makeAuthenticatedRequest('/v1/services', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(serviceData),
    });

    if (!response.ok) {
      let errorMessage = `Failed to create service: ${response.status} ${response.statusText}`;

      try {
        const errorResponse = await response.text();
        logger.error('Full error response:', errorResponse);

        if (errorResponse) {
          try {
            const errorData = JSON.parse(errorResponse);
            logger.error('Parsed error data:', errorData);

            if (
              errorData.errors &&
              Array.isArray(errorData.errors) &&
              errorData.errors.length > 0
            ) {
              const firstError = errorData.errors[0];
              errorMessage = firstError.errorMessage || firstError.message || errorMessage;

              // Log all errors for debugging
              errorData.errors.forEach((err: any, i: number) => {
                logger.error(`Error ${i + 1}:`, err);
              });
            } else if (errorData.message) {
              errorMessage = errorData.message;
            } else if (errorData.error) {
              errorMessage = errorData.error;
            }
          } catch (parseError) {
            // Response wasn't JSON, use raw text
            if (errorResponse.length < 500) {
              errorMessage = errorResponse;
            }
          }
        }

        if (response.status === 422) {
          errorMessage += ' - Validation failed. Check that all required fields are provided.';
        } else if (response.status === 400) {
          errorMessage += ' - Bad request. Check the request format and required fields.';
        } else if (response.status === 403) {
          errorMessage += ' - Access denied. You may not have permission to create services.';
        }
      } catch (textError) {
        logger.error('Error reading response text:', textError);
      }

      throw new Error(errorMessage);
    }

    const result = await response.json();
    logger.log('Service created successfully:', result);
    return result;
  }

  async deleteService(serviceId: string): Promise<void> {
    logger.log('Deleting service:', serviceId);

    const response = await this.makeAuthenticatedRequest(
      `/v1/services/${encodeURIComponent(serviceId)}`,
      {
        method: 'DELETE',
      }
    );

    if (!response.ok) {
      throw new Error(`Failed to delete service: ${response.status} ${response.statusText}`);
    }

    logger.log('Service deleted successfully');
  }

  async getServiceStations(serviceId: string): Promise<Station[]> {
    const response = await this.makeAuthenticatedRequest(
      `/v1/services/${encodeURIComponent(serviceId)}/stations`
    );
    if (!response.ok) {
      throw new Error(
        `Failed to fetch service stations: ${response.status} ${response.statusText}`
      );
    }
    const data = await response.json();
    return normalizeStationRates(Array.isArray(data) ? data : []);
  }

  // Sites API methods
  async createSite(siteData: {
    siteName: string;
    country: string;
    timezone: string;
    description?: string;
  }): Promise<Site> {
    logger.log('Creating site:', {
      url: `${getBaseUrl()}/v3/sites`,
      payload: siteData,
    });

    const response = await this.makeAuthenticatedRequest('/v3/sites', {
      method: 'POST',
      body: JSON.stringify(siteData),
    });

    logger.log('Site creation response:', {
      status: response.status,
      statusText: response.statusText,
      headers: Object.fromEntries(response.headers.entries()),
    });

    if (!response.ok) {
      let errorMessage = `Failed to create site: ${response.status} ${response.statusText}`;
      let errorDetails = '';
      let fullErrorResponse = '';

      try {
        const errorResponse = await response.text();
        fullErrorResponse = errorResponse;
        logger.error('Full site creation error response:', {
          status: response.status,
          statusText: response.statusText,
          responseText: errorResponse,
          responseLength: errorResponse.length,
        });

        // Try to parse structured error response
        if (errorResponse) {
          try {
            const errorData = JSON.parse(errorResponse);
            logger.error('Parsed error data:', errorData);

            if (
              errorData.errors &&
              Array.isArray(errorData.errors) &&
              errorData.errors.length > 0
            ) {
              const firstError = errorData.errors[0];
              errorMessage = firstError.errorMessage || firstError.message || errorMessage;
              errorDetails = firstError.details || firstError.resource || firstError.field || '';

              // Log all error details for debugging
              logger.error('Detailed error info:', {
                errorMessage: firstError.errorMessage,
                message: firstError.message,
                details: firstError.details,
                resource: firstError.resource,
                field: firstError.field,
                code: firstError.code,
                fullError: firstError,
              });
            } else if (errorData.message) {
              errorMessage = errorData.message;
            } else if (errorData.error) {
              errorMessage =
                typeof errorData.error === 'string'
                  ? errorData.error
                  : JSON.stringify(errorData.error);
            }

            // Include any validation errors
            if (errorData.validationErrors) {
              errorDetails += ` Validation errors: ${JSON.stringify(errorData.validationErrors)}`;
            }
          } catch (parseError) {
            logger.error('Failed to parse error response as JSON:', parseError);
            // If parsing fails, use the raw error text if it's reasonable length
            if (errorResponse.length > 0 && errorResponse.length < 1000) {
              errorDetails = errorResponse;
            }
          }
        }

        // Add specific guidance for different error codes
        if (response.status === 422) {
          errorMessage += ' - Validation failed';
          if (errorDetails) {
            errorMessage += `: ${errorDetails}`;
          } else if (fullErrorResponse) {
            errorMessage += `. Server response: ${fullErrorResponse.substring(0, 200)}${fullErrorResponse.length > 200 ? '...' : ''}`;
          } else {
            errorMessage += '. Check that all field values are valid and within acceptable ranges.';
          }
        } else if (response.status === 400) {
          errorMessage += ' - Bad request. Check the request format and required fields.';
        } else if (response.status === 403) {
          errorMessage += ' - Access denied. You may not have permission to create sites.';
        } else if (response.status === 409) {
          errorMessage += ' - Conflict. A site with this name may already exist.';
        }
      } catch (textError) {
        logger.error('Error reading response text:', textError);
        errorMessage += ` (Unable to read error details: ${textError instanceof Error ? textError.message : String(textError)})`;
      }

      throw new Error(errorMessage);
    }

    const result = await response.json();
    logger.log('Site created successfully:', result);
    return result;
  }

  async createRole(roleData: Partial<Role>): Promise<Role> {
    const response = await this.makeAuthenticatedRequest('/v3/roles', {
      method: 'POST',
      body: JSON.stringify(roleData),
    });

    if (!response.ok) {
      const errorText = await response.text();
      logger.error('Create role error:', errorText);
      throw new Error(`Failed to create role: ${response.status} ${response.statusText}`);
    }

    return await response.json();
  }

  async updateRole(roleId: string, roleData: Partial<Role>): Promise<Role> {
    const response = await this.makeAuthenticatedRequest(
      `/v3/roles/${encodeURIComponent(roleId)}`,
      {
        method: 'PUT',
        body: JSON.stringify(roleData),
      }
    );

    if (!response.ok) {
      const errorText = await response.text();
      logger.error('Update role error:', errorText);
      throw new Error(`Failed to update role: ${response.status} ${response.statusText}`);
    }

    return await response.json();
  }

  async deleteRole(roleId: string): Promise<void> {
    const response = await this.makeAuthenticatedRequest(
      `/v3/roles/${encodeURIComponent(roleId)}`,
      {
        method: 'DELETE',
      }
    );

    if (!response.ok) {
      const errorText = await response.text();
      logger.error('Delete role error:', errorText);
      throw new Error(`Failed to delete role: ${response.status} ${response.statusText}`);
    }
  }

  // Get Class of Service (CoS) options
  // NOTE: Swagger only catalogs /v1/cos; /v3/cos may exist on some controllers but is non-standard.
  async getClassOfService(): Promise<ClassOfService[]> {
    try {
      const response = await this.makeAuthenticatedRequest('/v1/cos', {}, 8000);

      if (!response.ok) {
        logger.warn(`Failed to fetch CoS: ${response.status} ${response.statusText}`);
        return [];
      }

      const data = await response.json();

      if (Array.isArray(data)) {
        logger.log(`✓ Successfully loaded ${data.length} Class of Service options`);
        return data;
      } else {
        logger.warn('CoS response is not an array:', data);
        return [];
      }
    } catch (error) {
      logger.error('Error fetching CoS:', error);
      return [];
    }
  }

  // Get Topologies (VLANs) options
  async getTopologies(): Promise<Topology[]> {
    // Check cache first - topologies rarely change, cache for 30 minutes
    const cacheKey = controllerScopedKey('topologies');
    const cached = cacheService.get<Topology[]>(cacheKey);
    if (cached) {
      logger.log(`✓ Returned ${cached.length} topologies from cache`);
      return cached;
    }

    try {
      const response = await this.makeAuthenticatedRequest('/v3/topologies', {}, 8000);

      if (!response.ok) {
        logger.warn(`Failed to fetch topologies: ${response.status} ${response.statusText}`);
        return [];
      }

      const data = await response.json();

      if (Array.isArray(data)) {
        logger.log(`✓ Successfully loaded ${data.length} topology/VLAN options`);
        // Cache for 30 minutes
        cacheService.set(cacheKey, data, CACHE_TTL.VERY_LONG);
        return data;
      } else {
        logger.warn('Topologies response is not an array:', data);
        return [];
      }
    } catch (error) {
      logger.error('Error fetching topologies:', error);
      return [];
    }
  }

  async createTopology(topologyData: any): Promise<any> {
    cacheService.clear(controllerScopedKey('topologies'));
    const response = await this.makeAuthenticatedRequest('/v1/topologies', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(topologyData),
    });
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to create topology: ${response.status} - ${errorText}`);
    }
    return await response.json();
  }

  async updateTopology(topologyId: string, topologyData: any): Promise<any> {
    cacheService.clear(controllerScopedKey('topologies'));
    const response = await this.makeAuthenticatedRequest(
      `/v1/topologies/${encodeURIComponent(topologyId)}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(topologyData),
      }
    );
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to update topology: ${response.status} - ${errorText}`);
    }
    return await response.json();
  }

  async deleteTopology(topologyId: string): Promise<void> {
    cacheService.clear(controllerScopedKey('topologies'));
    const response = await this.makeAuthenticatedRequest(
      `/v1/topologies/${encodeURIComponent(topologyId)}`,
      {
        method: 'DELETE',
      }
    );
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to delete topology: ${response.status} - ${errorText}`);
    }
  }

  // Get AAA Policies (RADIUS configurations)
  async getAaaPolicies(): Promise<AaaPolicy[]> {
    try {
      // Swagger: GET /v1/aaapolicy (no hyphen)
      const response = await this.makeAuthenticatedRequest('/v1/aaapolicy', {}, 8000);
      if (!response.ok) {
        logger.warn(`AAA Policies API returned status ${response.status}`);
        return [];
      }
      const data = await response.json();
      return Array.isArray(data) ? data : (data?.policies ?? data?.aaapolicies ?? []);
    } catch (error) {
      logger.warn('Failed to fetch AAA policies:', error);
      return [];
    }
  }

  // ============================================================================
  // Device Group Management
  // ============================================================================

  /**
   * Get device groups for a specific site
   */
  async getDeviceGroupsBySite(siteId: string): Promise<any[]> {
    try {
      logger.log(`[API] Fetching site details to get device groups for site ${siteId}...`);

      // Fetch the full site object - device groups are nested in it
      const siteResponse = await this.makeAuthenticatedRequest(
        `/v3/sites/${encodeURIComponent(siteId)}`
      );

      if (!siteResponse.ok) {
        logger.warn(`Failed to fetch site details: ${siteResponse.status}`);
        return [];
      }

      const site = await siteResponse.json();
      logger.log(`[API] Site details fetched for ${siteId}`);
      logger.log(`[API] Site.deviceGroups:`, site.deviceGroups);

      // Device groups are nested in the site object
      const deviceGroups = site.deviceGroups || [];
      logger.log(`[API] Found ${deviceGroups.length} device groups for site ${siteId}`);

      return deviceGroups;
    } catch (error) {
      logger.error(`[API] Error fetching device groups for site ${siteId}:`, error);
      return [];
    }
  }

  // ============================================================================
  // Profile Management
  // ============================================================================

  /**
   * Get all profiles
   */
  async getProfiles(): Promise<any[]> {
    // Try multiple endpoint patterns
    const endpoints = ['/v3/profiles', '/v1/profiles', '/v3/approfiles', '/v3/networkprofiles'];

    for (const endpoint of endpoints) {
      try {
        const response = await this.makeAuthenticatedRequest(endpoint, {}, 8000);
        if (response.ok) {
          const data = await response.json();
          logger.log(`Found profiles at ${endpoint}`);
          return Array.isArray(data) ? data : [];
        }
      } catch (error) {
        continue;
      }
    }

    logger.warn('No profiles endpoint found');
    return [];
  }

  async createProfile(profileData: any): Promise<any> {
    const response = await this.makeAuthenticatedRequest('/v3/profiles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(profileData),
    });
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to create profile: ${response.status} - ${errorText}`);
    }
    return await response.json();
  }

  async updateProfile(profileId: string, profileData: any): Promise<any> {
    const response = await this.makeAuthenticatedRequest(
      `/v3/profiles/${encodeURIComponent(profileId)}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(profileData),
      }
    );
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to update profile: ${response.status} - ${errorText}`);
    }
    return await response.json();
  }

  async deleteProfile(profileId: string): Promise<void> {
    const response = await this.makeAuthenticatedRequest(
      `/v3/profiles/${encodeURIComponent(profileId)}`,
      {
        method: 'DELETE',
      }
    );
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to delete profile: ${response.status} - ${errorText}`);
    }
  }

  /**
   * Get profiles for a specific device group
   */
  async getProfilesByDeviceGroup(deviceGroupId: string): Promise<any[]> {
    const endpoint = `/v3/devicegroups/${encodeURIComponent(deviceGroupId)}/profiles`;
    try {
      const response = await this.makeAuthenticatedRequest(endpoint, {}, 8000);
      if (response.ok) {
        const data = await response.json();
        return Array.isArray(data) ? data : [];
      }
      if (response.status !== 404) {
        logger.warn(`Profiles for device group ${deviceGroupId} returned ${response.status}`);
      }
    } catch (error) {
      logger.log(
        `Profiles fetch threw for ${deviceGroupId}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    return [];
  }

  /**
   * Get profile by ID
   */
  async getProfileById(profileId: string): Promise<any | null> {
    try {
      const response = await this.makeAuthenticatedRequest(
        `/v3/profiles/${encodeURIComponent(profileId)}`,
        {},
        8000
      );
      if (response.ok) return await response.json();
    } catch {
      // fall through
    }
    return null;
  }

  // ============================================================================
  // Service/WLAN Assignment to Profiles
  // ============================================================================

  /**
   * Assign a service/WLAN to a profile with interface/radio specification
   * The controller requires specifying which interfaces (radios, ports) receive the WLAN
   */
  async assignServiceToProfileWithInterfaces(
    serviceId: string,
    profileId: string,
    interfaces?: {
      radio1?: boolean;
      radio2?: boolean;
      radio3?: boolean;
      port1?: boolean;
      port2?: boolean;
      port3?: boolean;
    }
  ): Promise<void> {
    logger.log(
      `Assigning service ${serviceId} to profile ${profileId} with interfaces:`,
      interfaces
    );

    // Method 1: Try updating profile with radioIfList (Extreme Platform ONE API format)
    // API expects: radioIfList: [{ serviceId: "...", index: 1 }, { serviceId: "...", index: 2 }]
    // where index 1=Radio1 (2.4GHz), index 2=Radio2 (5GHz), index 3=Radio3 (6GHz)
    try {
      const profile = await this.getProfileById(profileId);
      if (profile) {
        const updatePayload = { ...profile };

        // Determine available radios based on device type
        // Reference: Extreme Platform ONE AP models and their radio capabilities
        const deviceType = profile.apPlatform || profile.deviceType || profile.hardwareType || '';
        const dt = deviceType.toUpperCase();

        // All APs have Radio 1 (2.4GHz)
        const hasRadio1 = true;

        // Single-band APs (Radio 1 only): AP505, APVMAP, SA201
        const isSingleBand =
          (dt.includes('AP505') && !dt.includes('AP5050')) ||
          dt.includes('APVMAP') ||
          dt.includes('SA201');

        // Tri-band APs (Radio 1, 2, 3): AP4000/4020 series, AP5010/5020/5050 series
        const isTriBand =
          dt.includes('AP4000') ||
          dt.includes('AP4020') ||
          dt.includes('AP5010') ||
          dt.includes('AP5020') ||
          dt.includes('AP5050') ||
          dt.includes('WI-FI 6E') ||
          dt.includes('WIFI6E');

        // Radio 2 (5GHz): All except single-band
        const hasRadio2 = !isSingleBand;

        // Radio 3 (6GHz): Only tri-band APs
        // Note: Radio 3 requires WPA3 or OWE per Wi-Fi 6E standard - but we enable it here
        // and let the controller enforce security requirements
        const hasRadio3 = isTriBand;

        // Build radioIfList entries for requested radios (only if AP supports them)
        const newRadioEntries: Array<{ serviceId: string; index: number }> = [];
        if (interfaces?.radio1 && hasRadio1) newRadioEntries.push({ serviceId, index: 1 });
        if (interfaces?.radio2 && hasRadio2) newRadioEntries.push({ serviceId, index: 2 });
        if (interfaces?.radio3 && hasRadio3) newRadioEntries.push({ serviceId, index: 3 });

        logger.log(
          `Profile ${profileId} device type: ${deviceType}, radios: R1=${hasRadio1}, R2=${hasRadio2}, R3=${hasRadio3}`
        );

        // Merge with existing radioIfList, avoiding duplicates
        const existingRadioIfList: Array<{ serviceId: string; index: number }> =
          profile.radioIfList || [];
        const mergedRadioIfList = [...existingRadioIfList];

        for (const newEntry of newRadioEntries) {
          const exists = mergedRadioIfList.some(
            (e) => e.serviceId === newEntry.serviceId && e.index === newEntry.index
          );
          if (!exists) {
            mergedRadioIfList.push(newEntry);
          }
        }
        updatePayload.radioIfList = mergedRadioIfList;

        // Build wiredIfList for wired ports if requested
        if (interfaces?.port1 || interfaces?.port2 || interfaces?.port3) {
          const newWiredEntries: Array<{ serviceId: string; index: number }> = [];
          if (interfaces?.port1) newWiredEntries.push({ serviceId, index: 1 });
          if (interfaces?.port2) newWiredEntries.push({ serviceId, index: 2 });
          if (interfaces?.port3) newWiredEntries.push({ serviceId, index: 3 });

          const existingWiredIfList: Array<{ serviceId: string; index: number }> =
            profile.wiredIfList || [];
          const mergedWiredIfList = [...existingWiredIfList];

          for (const newEntry of newWiredEntries) {
            const exists = mergedWiredIfList.some(
              (e) => e.serviceId === newEntry.serviceId && e.index === newEntry.index
            );
            if (!exists) {
              mergedWiredIfList.push(newEntry);
            }
          }
          updatePayload.wiredIfList = mergedWiredIfList;
        }

        logger.log(`Updating profile with radioIfList:`, updatePayload.radioIfList);

        const response = await this.makeAuthenticatedRequest(
          `/v3/profiles/${encodeURIComponent(profileId)}`,
          {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(updatePayload),
          }
        );

        if (response.ok) {
          logger.log(`Successfully assigned service to profile interfaces via radioIfList`);
          return;
        } else {
          const errorText = await response.text();
          logger.warn(`Profile update via PUT failed (${response.status}):`, errorText);
        }
      }
    } catch (error) {
      logger.warn('Profile update method failed:', error);
    }

    // Method 2: Try dedicated assignment endpoints as fallback
    const assignmentEndpoints = [
      `/v3/profiles/${encodeURIComponent(profileId)}/services`,
      `/v1/profiles/${encodeURIComponent(profileId)}/services`,
    ];

    // Build interface assignment for fallback endpoints
    const interfaceAssignment: any = {};
    if (interfaces) {
      if (interfaces.radio1) interfaceAssignment.radio1 = serviceId;
      if (interfaces.radio2) interfaceAssignment.radio2 = serviceId;
      if (interfaces.radio3) interfaceAssignment.radio3 = serviceId;
      if (interfaces.port1) interfaceAssignment.port1 = serviceId;
      if (interfaces.port2) interfaceAssignment.port2 = serviceId;
      if (interfaces.port3) interfaceAssignment.port3 = serviceId;
    }

    for (const endpoint of assignmentEndpoints) {
      try {
        const response = await this.makeAuthenticatedRequest(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            serviceId,
            profileId,
            interfaces: interfaceAssignment,
          }),
        });

        if (response.ok) {
          logger.log(`Successfully assigned via ${endpoint}`);
          return;
        }
      } catch (error) {
        continue;
      }
    }

    throw new Error(`Failed to assign service ${serviceId} to profile ${profileId}`);
  }

  /**
   * Assign a service/WLAN to a profile (legacy method - assigns to all radios)
   */
  async assignServiceToProfile(serviceId: string, profileId: string): Promise<void> {
    // Default to all radios when no specific interfaces provided
    return this.assignServiceToProfileWithInterfaces(serviceId, profileId, {
      radio1: true,
      radio2: true,
      radio3: true,
    });
  }

  /**
   * Trigger profile synchronization / configuration deployment
   *
   * ExtremeCloud IQ uses the /deployments endpoint to push configuration to devices.
   * Profile changes are automatically tracked and can be pushed via this deployment mechanism.
   * If deployment API is unavailable, changes will be applied during next AP check-in.
   */
  async syncProfile(
    profileId: string
  ): Promise<{ success: boolean; message: string; deploymentId?: string }> {
    logger.log(`Triggering configuration deployment for profile ${profileId}`);

    // First, try to get devices associated with this profile
    let deviceIds: number[] = [];
    try {
      const profile = await this.getProfileById(profileId);
      if (profile && profile.deviceIds) {
        deviceIds = profile.deviceIds;
      }
    } catch (error) {
      logger.log(`Could not fetch device IDs for profile ${profileId}`);
    }

    // Try the ExtremeCloud IQ deployment API (POST /deployments)
    // This is the official way to push configuration changes
    if (deviceIds.length > 0) {
      try {
        const deploymentPayload = {
          devices: {
            ids: deviceIds,
          },
          policy: {
            enable_complete_configuration_update: false, // Delta config only
          },
        };

        const response = await this.makeAuthenticatedRequest('/deployments', {
          method: 'POST',
          body: JSON.stringify(deploymentPayload),
        });

        if (response.ok) {
          const result = await response.json();
          logger.log(`Successfully triggered deployment for profile ${profileId}`, result);
          return {
            success: true,
            message: 'Configuration deployment initiated successfully',
            deploymentId: result.id || result.deployment_id,
          };
        }
      } catch (error) {
        logger.log(
          `Deployment API not available: ${error instanceof Error ? error.message : 'Unknown error'}`
        );
      }
    }

    // Try legacy sync endpoints as fallback (for ExtremeCloud IQ Controller / on-premise)
    const legacyEndpoints = [
      `/v3/profiles/${encodeURIComponent(profileId)}/sync`,
      `/v1/profiles/${encodeURIComponent(profileId)}/sync`,
    ];

    for (const endpoint of legacyEndpoints) {
      try {
        const response = await this.makeAuthenticatedRequest(endpoint, {
          method: 'POST',
        });

        if (response.ok) {
          logger.log(`Successfully triggered sync via legacy endpoint ${endpoint}`);
          return {
            success: true,
            message: 'Profile sync triggered successfully',
          };
        }
      } catch (error) {
        continue;
      }
    }

    // No explicit sync needed - ExtremeCloud IQ applies changes automatically
    // Profile modifications via PUT are immediately stored and pushed on next AP check-in
    logger.log(
      `Profile ${profileId} updated - configuration will be applied during next device check-in`
    );
    return {
      success: true,
      message:
        'Profile updated successfully. Configuration will be applied automatically during next device check-in (typically within 5 minutes).',
    };
  }

  /**
   * Sync multiple profiles (batch operation)
   * Uses the ExtremeCloud IQ deployment API when device IDs are available
   */
  async syncMultipleProfiles(profileIds: string[]): Promise<{
    success: boolean;
    message: string;
    results?: Array<{ profileId: string; success: boolean; message: string }>;
  }> {
    logger.log(`Triggering sync for ${profileIds.length} profiles`);

    if (profileIds.length === 0) {
      return { success: true, message: 'No profiles to sync' };
    }

    // Collect all device IDs from all profiles for batch deployment
    const allDeviceIds: number[] = [];
    for (const profileId of profileIds) {
      try {
        const profile = await this.getProfileById(profileId);
        if (profile && profile.deviceIds) {
          allDeviceIds.push(...profile.deviceIds);
        }
      } catch (error) {
        logger.log(`Could not fetch device IDs for profile ${profileId}`);
      }
    }

    // Try batch deployment via ExtremeCloud IQ deployment API
    if (allDeviceIds.length > 0) {
      try {
        const deploymentPayload = {
          devices: {
            ids: [...new Set(allDeviceIds)], // Deduplicate device IDs
          },
          policy: {
            enable_complete_configuration_update: false,
          },
        };

        const response = await this.makeAuthenticatedRequest('/deployments', {
          method: 'POST',
          body: JSON.stringify(deploymentPayload),
        });

        if (response.ok) {
          const result = await response.json();
          logger.log(
            `Successfully triggered batch deployment for ${profileIds.length} profiles`,
            result
          );
          return {
            success: true,
            message: `Configuration deployment initiated for ${profileIds.length} profiles`,
          };
        }
      } catch (error) {
        logger.log(
          `Batch deployment API not available: ${error instanceof Error ? error.message : 'Unknown error'}`
        );
      }
    }

    // Fall back to individual syncs
    logger.log('Batch deployment not available, falling back to individual profile syncs');
    const results = await Promise.all(
      profileIds.map(async (id) => {
        const result = await this.syncProfile(id);
        return { profileId: id, ...result };
      })
    );

    const allSucceeded = results.every((r) => r.success);
    return {
      success: allSucceeded,
      message: allSucceeded
        ? `All ${profileIds.length} profiles updated successfully. Configuration will be applied during next device check-in.`
        : `Some profiles failed to sync`,
      results,
    };
  }

  // Check if an endpoint is available (returns true if endpoint exists and is reachable)
  async checkEndpointAvailability(endpoint: string): Promise<boolean> {
    try {
      // Use HEAD request to check availability without downloading data
      const response = await this.makeAuthenticatedRequest(
        endpoint,
        {
          method: 'HEAD',
        },
        3000
      ); // Short timeout for availability check

      return response.ok || response.status === 405; // 405 = Method Not Allowed but endpoint exists
    } catch (error) {
      return false;
    }
  }

  // Safe API call that checks availability first
  async safeMakeRequest<T>(
    endpoint: string,
    options: RequestInit = {},
    fallback: T,
    checkAvailability: boolean = false
  ): Promise<T> {
    try {
      if (checkAvailability && !(await this.checkEndpointAvailability(endpoint))) {
        logger.log(`Endpoint ${endpoint} not available, using fallback`);
        return fallback;
      }

      const response = await this.makeAuthenticatedRequest(endpoint, options);
      if (!response.ok) {
        logger.warn(
          `API call to ${endpoint} failed with status ${response.status}, using fallback`
        );
        return fallback;
      }

      return await response.json();
    } catch (error) {
      logger.log(
        `API call to ${endpoint} failed, using fallback:`,
        error instanceof Error ? error.message : 'Unknown error'
      );
      return fallback;
    }
  }

  // ============================================================================
  // Site-based WLAN and Profile Queries
  // ============================================================================

  /**
   * Get all services/WLANs assigned to a specific site
   * This discovers which WLANs are active in a site by checking profiles
   */
  async getServicesBySite(siteId: string): Promise<any[]> {
    logger.log(`[API] Fetching services for site ${siteId}`);

    try {
      // Get device groups for this site
      const deviceGroups = await this.getDeviceGroupsBySite(siteId);
      logger.log(
        `[API] Found ${deviceGroups.length} device groups for site ${siteId}:`,
        deviceGroups
      );

      if (deviceGroups.length === 0) {
        logger.log(`[API] No device groups found for site ${siteId}`);
        return [];
      }

      // Get all profiles for these device groups
      const allProfiles: any[] = [];
      for (const group of deviceGroups) {
        try {
          const profiles = await this.getProfilesByDeviceGroup(group.id);
          logger.log(
            `[API] Found ${profiles.length} profiles in device group ${group.id}:`,
            profiles
          );
          allProfiles.push(...profiles);
        } catch (error) {
          logger.warn(`[API] Failed to fetch profiles for device group ${group.id}:`, error);
        }
      }

      logger.log(`[API] Total profiles found: ${allProfiles.length}`);

      // Extract unique services from all profiles
      const serviceIds = new Set<string>();
      allProfiles.forEach((profile) => {
        logger.log(`[API] Checking profile ${profile.id || profile.name} for services...`);
        logger.log(`[API]   Profile.services:`, profile.services);

        if (profile.services && Array.isArray(profile.services)) {
          profile.services.forEach((serviceId: string) => {
            logger.log(`[API]   Found service ID: ${serviceId}`);
            serviceIds.add(serviceId);
          });
        } else {
          logger.log(`[API]   No services array found on profile`);
        }
      });

      logger.log(`[API] Unique service IDs found: ${serviceIds.size}`, Array.from(serviceIds));

      // Fetch full service details
      const services: any[] = [];
      for (const serviceId of serviceIds) {
        try {
          logger.log(`[API] Fetching service details for ${serviceId}...`);
          const service = await this.getServiceById(serviceId);
          if (service) {
            logger.log(`[API] Service ${serviceId} fetched successfully:`, service);
            services.push(service);
          } else {
            logger.log(`[API] Service ${serviceId} returned null`);
          }
        } catch (error) {
          logger.warn(`[API] Failed to fetch service ${serviceId}:`, error);
        }
      }

      logger.log(`[API] Found ${services.length} services for site ${siteId}`);
      return services;
    } catch (error) {
      logger.error(`[API] Failed to fetch services for site ${siteId}:`, error);
      return [];
    }
  }

  /**
   * Get a summary of WLAN assignments for a site
   * Returns: { site, deviceGroups, profiles, wlans, assignments }
   */
  async getSiteWLANAssignmentSummary(siteId: string): Promise<any> {
    logger.log(`[API] Fetching WLAN assignment summary for site ${siteId}`);

    try {
      // First, fetch the site details to get device groups (they're nested in the site object)
      logger.log(`[API] Fetching site details for ${siteId}...`);
      const siteResponse = await this.makeAuthenticatedRequest(
        `/v3/sites/${encodeURIComponent(siteId)}`
      );

      if (!siteResponse.ok) {
        throw new Error(`Failed to fetch site details: ${siteResponse.status}`);
      }

      const site = await siteResponse.json();
      logger.log(`[API] Site details fetched:`, site);
      logger.log(`[API] Site.deviceGroups:`, site.deviceGroups);

      // Device groups are nested in the site object
      const deviceGroups = site.deviceGroups || [];
      logger.log(`[API] Using ${deviceGroups.length} device groups from site data`);

      // Now get profiles and services using these device groups
      const [profilesWithWLANs, services] = await Promise.all([
        this.getProfilesWithWLANsBySiteData(siteId, deviceGroups),
        this.getServicesBySiteData(siteId, deviceGroups),
      ]);

      const result = {
        siteId,
        deviceGroupCount: deviceGroups.length,
        profileCount: profilesWithWLANs.length,
        wlanCount: services.length,
        deviceGroups,
        profiles: profilesWithWLANs,
        wlans: services,
      };

      logger.log(`[API] Summary complete:`, result);
      return result;
    } catch (error) {
      logger.error(`[API] Failed to fetch WLAN assignment summary for site ${siteId}:`, error);
      throw error;
    }
  }

  /**
   * Get services/WLANs for a site using device groups from site data
   */
  private async getServicesBySiteData(siteId: string, deviceGroups: any[]): Promise<any[]> {
    logger.log(
      `[API] Fetching services for site ${siteId} using ${deviceGroups.length} device groups`
    );

    if (deviceGroups.length === 0) {
      logger.log(`[API] No device groups provided`);
      return [];
    }

    try {
      // Get all profiles for these device groups
      const allProfiles: any[] = [];
      for (const group of deviceGroups) {
        try {
          const profiles = await this.getProfilesByDeviceGroup(group.id);
          logger.log(
            `[API] Found ${profiles.length} profiles in device group ${group.id}:`,
            profiles
          );
          allProfiles.push(...profiles);
        } catch (error) {
          logger.warn(`[API] Failed to fetch profiles for device group ${group.id}:`, error);
        }
      }

      logger.log(`[API] Total profiles found: ${allProfiles.length}`);

      // Extract unique services from all profiles
      const serviceIds = new Set<string>();
      allProfiles.forEach((profile) => {
        logger.log(`[API] Checking profile ${profile.id || profile.name} for services...`);
        logger.log(`[API]   Profile.services:`, profile.services);

        if (profile.services && Array.isArray(profile.services)) {
          profile.services.forEach((serviceId: string) => {
            logger.log(`[API]   Found service ID: ${serviceId}`);
            serviceIds.add(serviceId);
          });
        } else {
          logger.log(`[API]   No services array found on profile`);
        }
      });

      logger.log(`[API] Unique service IDs found: ${serviceIds.size}`, Array.from(serviceIds));

      // Fetch full service details
      const services: any[] = [];
      for (const serviceId of serviceIds) {
        try {
          logger.log(`[API] Fetching service details for ${serviceId}...`);
          const service = await this.getServiceById(serviceId);
          if (service) {
            logger.log(`[API] Service ${serviceId} fetched successfully:`, service);
            services.push(service);
          } else {
            logger.log(`[API] Service ${serviceId} returned null`);
          }
        } catch (error) {
          logger.warn(`[API] Failed to fetch service ${serviceId}:`, error);
        }
      }

      logger.log(`[API] Found ${services.length} services for site ${siteId}`);
      return services;
    } catch (error) {
      logger.error(`[API] Failed to fetch services for site ${siteId}:`, error);
      return [];
    }
  }

  /**
   * Get profiles with WLANs for a site using device groups from site data
   */
  private async getProfilesWithWLANsBySiteData(
    siteId: string,
    deviceGroups: any[]
  ): Promise<any[]> {
    logger.log(
      `[API] Fetching profiles with WLANs for site ${siteId} using ${deviceGroups.length} device groups`
    );

    if (deviceGroups.length === 0) {
      logger.log(`[API] No device groups provided`);
      return [];
    }

    try {
      // Get all profiles with their service assignments
      const profilesWithWLANs: any[] = [];

      for (const group of deviceGroups) {
        try {
          const profiles = await this.getProfilesByDeviceGroup(group.id);
          logger.log(`[API] Found ${profiles.length} profiles in device group ${group.id}`);

          // Enrich each profile with WLAN details
          for (const profile of profiles) {
            logger.log(`[API] ========== PROFILE STRUCTURE DEBUG ==========`);
            logger.log(`[API] Profile ID: ${profile.id || profile.profileId || 'unknown'}`);
            logger.log(`[API] Profile Name: ${profile.name || profile.profileName || 'unknown'}`);
            logger.log(`[API] Profile Keys:`, Object.keys(profile));
            logger.log(`[API] Full Profile Object:`, JSON.stringify(profile, null, 2));
            logger.log(`[API] Checking for WLANs in various field names...`);
            logger.log(`[API]   - profile.services:`, profile.services);
            logger.log(`[API]   - profile.wlans:`, profile.wlans);
            logger.log(`[API]   - profile.ssids:`, profile.ssids);
            logger.log(`[API]   - profile.networks:`, profile.networks);
            logger.log(`[API]   - profile.serviceIds:`, profile.serviceIds);
            logger.log(`[API]   - profile.wirelessServices:`, profile.wirelessServices);
            logger.log(`[API] ===============================================`);

            const wlans: any[] = [];

            if (profile.services && Array.isArray(profile.services)) {
              for (const serviceId of profile.services) {
                try {
                  const wlan = await this.getServiceById(serviceId);
                  if (wlan) {
                    wlans.push(wlan);
                  }
                } catch (error) {
                  logger.warn(`[API] Failed to fetch WLAN ${serviceId}:`, error);
                }
              }
            }

            profilesWithWLANs.push({
              ...profile,
              deviceGroupId: group.id,
              deviceGroupName: group.name || group.id,
              wlans,
            });
          }
        } catch (error) {
          logger.warn(`[API] Failed to fetch profiles for device group ${group.id}:`, error);
        }
      }

      logger.log(`[API] Found ${profilesWithWLANs.length} profiles with WLANs for site ${siteId}`);
      return profilesWithWLANs;
    } catch (error) {
      logger.error(`[API] Failed to fetch profiles with WLANs for site ${siteId}:`, error);
      return [];
    }
  }

  /**
   * Fetch widget data from Extreme Platform ONE
   * Endpoint: PUT /v1/sites/{siteId}/report (11.01+), GET /v1/report/sites/{siteId} (10.x)
   *
   * @param siteId - Site ID to fetch data for
   * @param widgetIds - Array of widget IDs to fetch (e.g., ['rfQuality', 'topAppGroupsByThroughputReport'])
   * @param duration - Time range (e.g., '3H', '24H', '7D', '30D')
   * @param resolution - Data resolution in minutes (default: 15)
   * @returns Promise with widget data
   */
  async fetchWidgetData(
    siteId: string,
    widgetIds: string[],
    duration: string = '24H',
    resolution: number = 15
  ): Promise<any> {
    try {
      const { token, trimToMs } = this.resolveReportDuration(duration);
      logger.log(`[API] Fetching widget data: ${widgetIds.join(', ')}`);
      const response = await this.fetchEntityReport(
        'sites',
        siteId,
        widgetIds.map((id) => `${id}|all`),
        token,
        resolution,
        15000
      );
      if (response.ok && trimToMs !== null) {
        const data = await response.json();
        this.trimReportToWindow(data, Date.now() - trimToMs);
        logger.log(`[API] ✓ Widget data fetched successfully`);
        return data;
      }

      if (!response.ok) {
        throw new Error(`Widget data fetch failed: ${response.status}`);
      }

      const data = await response.json();
      logger.log(`[API] ✓ Widget data fetched successfully`);

      return data;
    } catch (error) {
      logger.error(`[API] Failed to fetch widget data:`, error);
      throw error;
    }
  }

  /**
   * Fetch RF Quality (RFQI) data for a site
   * Widget ID: rfQuality
   * Returns RF quality metrics including signal strength, interference, etc.
   */
  async fetchRFQualityData(siteId: string, duration: string = '24H'): Promise<any> {
    try {
      const data = await this.fetchWidgetData(siteId, ['rfQuality'], duration);
      return data.rfQuality || data;
    } catch (error) {
      logger.error(`[API] Failed to fetch RF quality data:`, error);
      return null;
    }
  }

  /**
   * Fetch application analytics data
   * Includes top/worst apps by throughput, client count, and usage
   */
  async fetchApplicationAnalytics(siteId: string, duration: string = '24H'): Promise<any> {
    try {
      const widgetIds = [
        'topAppGroupsByThroughputReport',
        'topAppGroupsByClientCountReport',
        'topAppGroupsByUsage',
        'worstAppGroupsByThroughputReport',
      ];

      const data = await this.fetchWidgetData(siteId, widgetIds, duration);

      return {
        topByThroughput: data.topAppGroupsByThroughputReport || [],
        topByClients: data.topAppGroupsByClientCountReport || [],
        topByUsage: data.topAppGroupsByUsage || [],
        worstByThroughput: data.worstAppGroupsByThroughputReport || [],
      };
    } catch (error) {
      logger.error(`[API] Failed to fetch application analytics:`, error);
      return null;
    }
  }

  /**
   * Fetch organization-wide application insights
   * Used by the App Insights dashboard to show top/bottom categories
   * Endpoint: PUT /v3/sites/report org-wide or PUT /v1/sites/{id}/report (11.01+); GET /v1/report/sites[/{id}] (10.x)
   *
   * @param duration - Time range (e.g., '1D', '7D', '14D', '30D')
   * @returns Promise with app groups data for usage, client count, and throughput
   */
  async getAppInsights(duration: string = '14D', siteId?: string): Promise<any> {
    try {
      const widgetList = [
        'topAppGroupsByUsage',
        'topAppGroupsByClientCountReport',
        'topAppGroupsByThroughputReport',
        'worstAppGroupsByUsage',
        'worstAppGroupsByClientCountReport',
        'worstAppGroupsByThroughputReport',
      ].join(',');

      // Distribution widgets: the nearest servable window (3H/3D/14D) is used
      // as-is; there is no timeseries to trim.
      const { token } = this.resolveReportDuration(duration);
      logger.log(
        `[API] Fetching app insights data for duration: ${duration}${siteId ? `, site: ${siteId}` : ' (org-wide)'}`
      );
      const response = await this.fetchEntityReport(
        'sites',
        siteId ?? null,
        widgetList.split(',').map((w) => `${w}|all`),
        token,
        15
      );

      if (!response.ok) {
        throw new Error(`App insights fetch failed: ${response.status}`);
      }

      const data = await response.json();
      logger.log(`[API] ✓ App insights data fetched successfully`);

      return {
        topAppGroupsByUsage: data.topAppGroupsByUsage || [],
        topAppGroupsByClientCountReport: data.topAppGroupsByClientCountReport || [],
        topAppGroupsByThroughputReport: data.topAppGroupsByThroughputReport || [],
        worstAppGroupsByUsage: data.worstAppGroupsByUsage || [],
        worstAppGroupsByClientCountReport: data.worstAppGroupsByClientCountReport || [],
        worstAppGroupsByThroughputReport: data.worstAppGroupsByThroughputReport || [],
      };
    } catch (error) {
      logger.error(`[API] Failed to fetch app insights:`, error);
      throw error;
    }
  }

  /**
   * Fetch detailed station/client information by MAC address
   * Endpoint: GET /v1/stations/{macAddress}
   */
  async fetchStationDetails(macAddress: string): Promise<any> {
    try {
      const noCache = Date.now();
      const endpoint = `/v1/stations/${encodeURIComponent(macAddress)}?noCache=${noCache}`;

      logger.log(`[API] Fetching station details for MAC: ${macAddress}`);
      const response = await this.makeAuthenticatedRequest(endpoint, {}, 10000);

      if (!response.ok) {
        throw new Error(
          `Failed to fetch station details: ${response.status} ${response.statusText}`
        );
      }

      const data = await response.json();
      logger.log(`[API] Station details loaded for ${macAddress}:`, data);
      return data;
    } catch (error) {
      logger.error(`[API] Failed to fetch station details for ${macAddress}:`, error);
      throw error;
    }
  }

  /**
   * Fetch station events (connection, roaming, authentication history)
   * Tries sources in order:
   * 1. GET /v1/stations/{mac}/report?duration=3H&widgetList=muEvent
   * 2. GET /platformmanager/v2/logging/stations/events/query (dead on 11.01: 500 at 31 s)
   * 3. Fallback: Use audit logs filtered by MAC address
   * (/v1/stations/events/{mac} is disabled on the Gateway and is not tried.)
   */
  async fetchStationEvents(
    macAddress: string,
    startTime?: number,
    endTime?: number
  ): Promise<StationEvent[]> {
    try {
      // Default to last 30 days if not specified
      const now = Date.now();
      const thirtyDaysAgo = now - 30 * 24 * 60 * 60 * 1000;

      const start = startTime || thirtyDaysAgo;
      const end = endTime || now;
      const noCache = Date.now();

      logger.log(`[API] Attempting to fetch station events for MAC: ${macAddress}`);

      // The muEvent station-report widget is the timeline that works on this
      // Gateway — see src/lib/muEvents.ts for why the other routes are dead.
      const muEvents = await this.fetchMuEvents(macAddress);
      if (muEvents.length > 0) return muEvents;

      // Try platformmanager endpoint
      const primaryEndpoint = `/platformmanager/v2/logging/stations/events/query?query=${encodeURIComponent(macAddress)}&startTime=${start}&endTime=${end}&noCache=${noCache}`;
      const response = await this.makeAuthenticatedRequest(primaryEndpoint, {}, 15000);

      if (response.ok) {
        const data = await response.json();
        const events = data.stationEvents || (Array.isArray(data) ? data : []);
        if (events.length > 0) {
          logger.log(
            `[API] ✓ Loaded ${events.length} station events from platformmanager endpoint`
          );
          return this.normalizeStationEvents(events);
        }
      }

      // Try audit logs as fallback
      logger.warn(`[API] Station events endpoints returned no data, trying audit logs fallback...`);

      const auditLogs = await this.getAuditLogs(start, end);

      // Filter audit logs for this specific MAC address
      const stationLogs = auditLogs.filter((log) => {
        const description = (log.description || log.message || '').toLowerCase();
        const resource = (log.resource || log.resourceType || '').toLowerCase();
        const macLower = macAddress.toLowerCase();

        return description.includes(macLower) || resource.includes(macLower);
      });

      if (stationLogs.length > 0) {
        logger.log(`[API] ✓ Found ${stationLogs.length} station-related events in audit logs`);

        // Convert audit logs to station event format
        return stationLogs.map(
          (log) =>
            ({
              id: log.id,
              timestamp: this.normalizeTimestamp(log.timestamp || log.time),
              eventType: this.normalizeEventType(log.action || log.actionType || 'audit'),
              macAddress: macAddress,
              description: log.description || log.message,
              details: log.description || log.message || '',
              apName: log.apName || log.resource || '',
              ssid: log.ssid || '',
            }) as StationEvent
        );
      }

      logger.warn(`[API] No station events found for ${macAddress}`);
      return [];
    } catch (error) {
      logger.error(`[API] Failed to fetch station events for ${macAddress}:`, error);
      return [];
    }
  }

  /**
   * Normalize timestamp to milliseconds
   * Handles seconds (10 digits), milliseconds (13 digits), and ISO strings
   */
  private normalizeTimestamp(timestamp: any): string {
    if (!timestamp) return String(Date.now());

    // If it's a string that looks like an ISO date, convert it
    if (typeof timestamp === 'string' && timestamp.includes('T')) {
      const parsed = Date.parse(timestamp);
      if (!isNaN(parsed)) return String(parsed);
    }

    // Convert to number
    const ts = typeof timestamp === 'string' ? parseInt(timestamp, 10) : timestamp;
    if (isNaN(ts)) return String(Date.now());

    // If timestamp is less than 10^10, it's in seconds - convert to milliseconds
    // Unix timestamp in seconds: ~1.7 billion (10 digits)
    // Unix timestamp in milliseconds: ~1.7 trillion (13 digits)
    if (ts < 10000000000) {
      return String(ts * 1000);
    }

    return String(ts);
  }

  /**
   * Normalize station events to consistent format
   */
  private normalizeStationEvents(events: any[]): StationEvent[] {
    return events.map(
      (event) =>
        ({
          id: event.id || event.eventId || String(Math.random()),
          timestamp: this.normalizeTimestamp(event.timestamp || event.time || event.eventTime),
          eventType: this.normalizeEventType(
            event.eventType || event.type || event.action || 'Unknown'
          ),
          macAddress: event.macAddress || event.mac || event.clientMac || '',
          ipAddress: event.ipAddress || event.ip || event.clientIp,
          ipv6Address: event.ipv6Address || event.ipv6,
          apName: event.apName || event.ap || event.accessPoint || event.apDisplayName || '',
          apSerial: event.apSerial || event.apSerialNumber || event.serialNumber || '',
          ssid: event.ssid || event.network || event.wlanName || '',
          details: event.details || event.description || event.message || '',
          type: event.type || event.category,
          level: event.level || event.severity,
          category: event.category,
          context: event.context,
          // Additional troubleshooting fields
          channel: event.channel || event.radioChannel,
          band: event.band || event.frequency || event.radio,
          rssi: event.rssi || event.signalStrength || event.signal || event.rss,
          snr: event.snr || event.signalToNoise,
          dataRate: event.dataRate || event.phyRate || event.rate,
          previousAp: event.previousAp || event.fromAp || event.prevAp,
          previousApSerial: event.previousApSerial || event.fromApSerial,
          reasonCode: event.reasonCode || event.reason,
          statusCode: event.statusCode || event.status,
          authMethod: event.authMethod || event.auth || event.authentication,
        }) as StationEvent
    );
  }

  /**
   * Normalize event type to consistent naming
   */
  private normalizeEventType(eventType: string): string {
    const type = (eventType || '').toLowerCase();

    // Map various event type names to standard names
    if (type.includes('roam') || type.includes('handoff')) return 'Roam';
    if (type.includes('register') || type.includes('join')) return 'Registration';
    if (type.includes('deregister') || type.includes('leave') || type.includes('disconnect'))
      return 'De-registration';
    if (type.includes('associate') && !type.includes('dis')) return 'Associate';
    if (type.includes('disassociate') || type.includes('deassociate')) return 'Disassociate';
    if (type.includes('auth') && !type.includes('deauth')) return 'Authenticate';
    if (type.includes('deauth')) return 'Deauthenticate';
    if (type.includes('state') || type.includes('change')) return 'State Change';

    // Return original with first letter capitalized if no match
    return eventType.charAt(0).toUpperCase() + eventType.slice(1);
  }

  /** Raw station report carrying the muEvent widget, or null when unavailable. */
  private async fetchStationMuEventReport(macAddress: string): Promise<unknown | null> {
    try {
      const response = await this.makeAuthenticatedRequest(
        `/v1/stations/${encodeURIComponent(macAddress)}/report?duration=3H&widgetList=muEvent`,
        {},
        15000
      );
      if (!response.ok) {
        logger.warn(`[API] Station muEvent report returned ${response.status}`);
        return null;
      }
      return await response.json();
    } catch (error) {
      logger.warn('[API] Station muEvent report failed:', error);
      return null;
    }
  }

  private async fetchMuEvents(macAddress: string): Promise<StationEvent[]> {
    return parseMuEvents(await this.fetchStationMuEventReport(macAddress), macAddress);
  }

  /**
   * Fetch combined station events including AP events and RRM (SmartRF) events
   * This provides event correlation data for the Roaming Trail view
   * Endpoint: PUT /v1/stations/{macAddress}/report (11.01+), GET /v1/report/stations/{macAddress} (10.x)?widgetList=muEvent
   */
  async fetchStationEventsWithCorrelation(
    macAddress: string,
    duration: string = '24H',
    resolution: number = 15
  ): Promise<StationEventsResponse> {
    const emptyResponse: StationEventsResponse = {
      stationEvents: [],
      apEvents: [],
      smartRfEvents: [],
    };

    try {
      // `duration`/`resolution` are kept for callers but not sent: the Gateway
      // accepts only duration=3H on station reports (24H → 500 after 31 s), and
      // muEvent returns days of history regardless. The old
      // /v1/report/stations/{mac} path 404s.
      void duration;
      void resolution;
      const report = await this.fetchStationMuEventReport(macAddress);
      if (!report) {
        const stationEvents = await this.fetchStationEvents(macAddress);
        return { ...emptyResponse, stationEvents };
      }
      const data = report as any;
      const stationEvents = parseMuEvents(report, macAddress);

      // Normalize AP events
      const apEvents: APEvent[] = (data.apEvents || []).map((event: any) => ({
        id: event.id || event.eventId || String(Math.random()),
        timestamp: this.normalizeTimestamp(event.timestamp || event.time),
        eventType: event.eventType || event.type || 'AP Event',
        apName: event.apName || event.ap || '',
        apSerial: event.apSerial || event.serialNumber || '',
        details: event.details || event.description || event.message || '',
        type: event.type || event.category,
        level: event.level || event.severity,
        category: event.category,
        context: event.context,
      }));

      // Normalize RRM events (API calls them smartRfEvents)
      const smartRfEvents: RRMEvent[] = (data.smartRfEvents || []).map((event: any) => ({
        id: event.id || event.eventId || String(Math.random()),
        timestamp: this.normalizeTimestamp(event.timestamp || event.time),
        eventType: event.eventType || event.type || 'RRM Event',
        apName: event.apName || event.ap || '',
        apSerial: event.apSerial || event.serialNumber || '',
        radio: event.radio || event.radioName,
        channel: event.channel || event.newChannel,
        previousChannel: event.previousChannel || event.oldChannel,
        txPower: event.txPower || event.power || event.newPower,
        previousTxPower: event.previousTxPower || event.oldPower,
        band: event.band || event.frequency,
        reason: event.reason || event.triggerReason,
        details: event.details || event.description || event.message || '',
        type: event.type || event.category,
        level: event.level || event.severity,
      }));

      logger.log(
        `[API] ✓ Loaded ${stationEvents.length} station, ${apEvents.length} AP, ${smartRfEvents.length} RRM events`
      );

      return {
        stationEvents,
        apEvents,
        smartRfEvents,
      };
    } catch (error) {
      logger.error(`[API] Failed to fetch correlated events for ${macAddress}:`, error);
      // Fall back to regular station events
      try {
        const stationEvents = await this.fetchStationEvents(macAddress);
        return { ...emptyResponse, stationEvents };
      } catch {
        return emptyResponse;
      }
    }
  }

  // ==================== PHASE 1: STATE & ANALYTICS APIs ====================

  /**
   * Get real-time AP state information (optimized for dashboards)
   * Endpoint: GET /v1/state/aps
   */
  async getAPStates(): Promise<any[]> {
    try {
      logger.log('[API] Fetching AP states (real-time)');
      const response = await this.makeAuthenticatedRequest('/v1/state/aps', {}, 10000);

      if (!response.ok) {
        logger.warn(`AP states API returned ${response.status}`);
        return [];
      }

      const data = await response.json();
      logger.log(`[API] ✓ Loaded ${data?.length || 0} AP states`);
      return data || [];
    } catch (error) {
      logger.error('[API] Failed to fetch AP states:', error);
      return [];
    }
  }

  /**
   * Per-AP state. Unlike the bulk /v1/state/aps it carries
   * `controllerApTunnelStatus`, which is how a remote (WAN-tunnelled) AP is told
   * apart from a campus one — see src/lib/remoteAp.ts.
   * Endpoint: GET /v1/state/aps/{serial}
   */
  async getAccessPointState(serialNumber: string): Promise<Record<string, unknown> | null> {
    try {
      const response = await this.makeAuthenticatedRequest(
        `/v1/state/aps/${encodeURIComponent(serialNumber)}`,
        {},
        10000
      );
      if (!response.ok) return null;
      const data = await response.json();
      return data && typeof data === 'object' ? data : null;
    } catch {
      return null;
    }
  }

  /**
   * Get venue statistics for a site (comprehensive analytics)
   * Endpoint: GET /v3/sites/{siteId}/report/venue
   */
  async getVenueStatistics(
    siteId: string,
    duration: string = '24H',
    resolution: number = 15
  ): Promise<any> {
    try {
      const widgetList = [
        'ulDlUsageTimeseries',
        'ulDlThroughputTimeseries',
        'uniqueClientsTotalScorecard',
        'uniqueClientsPeakScorecard',
        'totalTrafficScorecard',
        'averageThroughputScorecard',
      ].join(',');

      const endpoint = `/v3/sites/${siteId}/report/venue?duration=${duration}&resolution=${resolution}&statType=sites&widgetList=${encodeURIComponent(widgetList)}`;

      logger.log(`[API] Fetching venue statistics for site: ${siteId}`);
      const response = await this.makeAuthenticatedRequest(endpoint, {}, 15000);

      if (!response.ok) {
        logger.warn(`Venue statistics API returned ${response.status}`);
        return null;
      }

      const data = await response.json();
      logger.log('[API] ✓ Loaded venue statistics:', Object.keys(data || {}));
      return data;
    } catch (error) {
      logger.error(`[API] Failed to fetch venue statistics for site ${siteId}:`, error);
      return null;
    }
  }

  /**
   * Get all switches (NEW - currently not supported in app!)
   * Endpoint: GET /v1/switches
   */
  async getSwitches(): Promise<any[]> {
    try {
      logger.log('[API] Fetching switches');
      const response = await this.makeAuthenticatedRequest('/v1/switches', {}, 10000);

      if (!response.ok) {
        logger.warn(`Switches API returned ${response.status}`);
        return [];
      }

      const data = await response.json();
      logger.log(`[API] ✓ Loaded ${data?.length || 0} switches`);
      return data || [];
    } catch (error) {
      logger.error('[API] Failed to fetch switches:', error);
      return [];
    }
  }

  /**
   * Get available device types
   * Endpoint: GET /v1/devices/types, /v1/device-types, /v3/devices/types
   */
  async getDeviceTypes(): Promise<string[]> {
    try {
      logger.log('[API] Fetching device types');
      const endpoints = [
        '/v1/devices/types',
        '/v1/device-types',
        '/v3/devices/types',
        '/platformmanager/v1/devices/types',
        '/v1/config/device-types',
      ];

      for (const endpoint of endpoints) {
        try {
          const response = await this.makeAuthenticatedRequest(endpoint, {}, 10000);
          if (response.ok) {
            const data = await response.json();
            const types = Array.isArray(data) ? data : data.deviceTypes || data.types || [];
            logger.log(`[API] ✓ Loaded ${types.length} device types`);
            return types;
          }
        } catch (err) {
          continue;
        }
      }

      // If no endpoint available, return default device types
      logger.warn('[API] Device types endpoint not available, returning default types');
      return [
        'Access Point',
        'Switch',
        'Router',
        'Gateway',
        'Controller',
        'Sensor',
        'Camera',
        'Firewall',
      ];
    } catch (error) {
      logger.error('[API] Failed to fetch device types:', error);
      // Return default types on error
      return [
        'Access Point',
        'Switch',
        'Router',
        'Gateway',
        'Controller',
        'Sensor',
        'Camera',
        'Firewall',
      ];
    }
  }

  // ==================== PHASE 5: DETAILED REPORTING APIs ====================

  /**
   * Get detailed station report
   * Endpoint: GET /v1/report/stations/{stationId}
   */
  async getStationReport(
    stationId: string,
    duration: string = '24H',
    widgetList?: string
  ): Promise<any> {
    try {
      let endpoint = `/v1/report/stations/${encodeURIComponent(stationId)}?duration=${duration}`;
      if (widgetList) endpoint += `&widgetList=${encodeURIComponent(widgetList)}`;
      logger.log(`[API] Fetching station report for: ${stationId}`);
      const response = await this.makeAuthenticatedRequest(endpoint, {}, 15000);

      if (!response.ok) {
        logger.warn(`Station report API returned ${response.status}`);
        return null;
      }

      const data = await response.json();
      logger.log('[API] ✓ Loaded station report');
      return data;
    } catch (error) {
      logger.error(`[API] Failed to fetch station report for ${stationId}:`, error);
      return null;
    }
  }

  // ==================== RF MANAGEMENT APIs ====================

  /**
   * Get all RF management profiles
   * Endpoint: GET /v3/rfmgmt
   */
  async getRFManagementProfiles(): Promise<any[]> {
    try {
      logger.log('[API] Fetching RF management profiles');
      const response = await this.makeAuthenticatedRequest('/v3/rfmgmt', {}, 10000);

      if (!response.ok) {
        logger.warn(`RF management API returned ${response.status}`);
        return [];
      }

      const data = await response.json();
      logger.log(`[API] ✓ Loaded ${data?.length || 0} RF management profiles`);
      return data || [];
    } catch (error) {
      logger.error('[API] Failed to fetch RF management profiles:', error);
      return [];
    }
  }

  async createRFManagementProfile(profileData: any): Promise<any> {
    const response = await this.makeAuthenticatedRequest('/v3/rfmgmt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(profileData),
    });
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to create RF profile: ${response.status} - ${errorText}`);
    }
    return await response.json();
  }

  async updateRFManagementProfile(profileId: string, profileData: any): Promise<any> {
    const response = await this.makeAuthenticatedRequest(
      `/v3/rfmgmt/${encodeURIComponent(profileId)}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(profileData),
      }
    );
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to update RF profile: ${response.status} - ${errorText}`);
    }
    return await response.json();
  }

  async deleteRFManagementProfile(profileId: string): Promise<void> {
    const response = await this.makeAuthenticatedRequest(
      `/v3/rfmgmt/${encodeURIComponent(profileId)}`,
      {
        method: 'DELETE',
      }
    );
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to delete RF profile: ${response.status} - ${errorText}`);
    }
  }

  /**
   * Get all IoT profiles
   * Endpoint: GET /v3/iotprofile
   */
  async getIoTProfiles(): Promise<any[]> {
    try {
      logger.log('[API] Fetching IoT profiles');
      const response = await this.makeAuthenticatedRequest('/v3/iotprofile', {}, 10000);

      if (!response.ok) {
        logger.warn(`IoT profiles API returned ${response.status}`);
        return [];
      }

      const data = await response.json();
      logger.log(`[API] ✓ Loaded ${data?.length || 0} IoT profiles`);
      return data || [];
    } catch (error) {
      logger.error('[API] Failed to fetch IoT profiles:', error);
      return [];
    }
  }

  async createIoTProfile(profileData: any): Promise<any> {
    const response = await this.makeAuthenticatedRequest('/v3/iotprofile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(profileData),
    });
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to create IoT profile: ${response.status} - ${errorText}`);
    }
    return await response.json();
  }

  async updateIoTProfile(profileId: string, profileData: any): Promise<any> {
    const response = await this.makeAuthenticatedRequest(
      `/v3/iotprofile/${encodeURIComponent(profileId)}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(profileData),
      }
    );
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to update IoT profile: ${response.status} - ${errorText}`);
    }
    return await response.json();
  }

  async deleteIoTProfile(profileId: string): Promise<void> {
    const response = await this.makeAuthenticatedRequest(
      `/v3/iotprofile/${encodeURIComponent(profileId)}`,
      {
        method: 'DELETE',
      }
    );
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to delete IoT profile: ${response.status} - ${errorText}`);
    }
  }

  // 11.01 answers /v4/airdefense (what its own UI calls); 10.x answers
  // /v3/adsp, and /v4/adsp is kept for builds that expose it (EPB-125).
  private adspBasePath: string | null = null;

  private async resolveAdspBasePath(): Promise<string> {
    if (this.adspBasePath) return this.adspBasePath;
    for (const base of ['/v4/airdefense', '/v3/adsp', '/v4/adsp']) {
      try {
        const probe = await this.makeAuthenticatedRequest(base, {}, 8000);
        if (probe.status !== 404) {
          this.adspBasePath = base;
          return base;
        }
      } catch {
        // network/timeout — try the next candidate
      }
    }
    this.adspBasePath = '/v3/adsp';
    return this.adspBasePath;
  }

  /**
   * Get all ADSP profiles
   * Endpoint: GET /v3/adsp (fallback /v4/adsp)
   */
  async getADSPProfiles(): Promise<any[]> {
    try {
      logger.log('[API] Fetching ADSP profiles');
      const base = await this.resolveAdspBasePath();
      const response = await this.makeAuthenticatedRequest(base, {}, 10000);

      if (!response.ok) {
        logger.warn(`ADSP profiles API returned ${response.status}`);
        return [];
      }

      const data = await response.json();
      logger.log(`[API] ✓ Loaded ${data?.length || 0} ADSP profiles`);
      return data || [];
    } catch (error) {
      logger.error('[API] Failed to fetch ADSP profiles:', error);
      return [];
    }
  }

  async createADSPProfile(profileData: any): Promise<any> {
    const response = await this.makeAuthenticatedRequest(await this.resolveAdspBasePath(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(profileData),
    });
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to create ADSP profile: ${response.status} - ${errorText}`);
    }
    return await response.json();
  }

  async updateADSPProfile(profileId: string, profileData: any): Promise<any> {
    const response = await this.makeAuthenticatedRequest(
      `${await this.resolveAdspBasePath()}/${encodeURIComponent(profileId)}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(profileData),
      }
    );
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to update ADSP profile: ${response.status} - ${errorText}`);
    }
    return await response.json();
  }

  async deleteADSPProfile(profileId: string): Promise<void> {
    const response = await this.makeAuthenticatedRequest(
      `${await this.resolveAdspBasePath()}/${encodeURIComponent(profileId)}`,
      {
        method: 'DELETE',
      }
    );
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to delete ADSP profile: ${response.status} - ${errorText}`);
    }
  }

  /**
   * Get all analytics profiles
   * Endpoint: GET /v3/analytics
   */
  async getAnalyticsProfiles(): Promise<any[]> {
    try {
      logger.log('[API] Fetching analytics profiles');
      const response = await this.makeAuthenticatedRequest('/v3/analytics', {}, 10000);

      if (!response.ok) {
        logger.warn(`Analytics profiles API returned ${response.status}`);
        return [];
      }

      const data = await response.json();
      logger.log(`[API] ✓ Loaded ${data?.length || 0} analytics profiles`);
      return data || [];
    } catch (error) {
      logger.error('[API] Failed to fetch analytics profiles:', error);
      return [];
    }
  }

  async createAnalyticsProfile(profileData: any): Promise<any> {
    const response = await this.makeAuthenticatedRequest('/v3/analytics', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(profileData),
    });
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to create analytics profile: ${response.status} - ${errorText}`);
    }
    return await response.json();
  }

  async updateAnalyticsProfile(profileId: string, profileData: any): Promise<any> {
    const response = await this.makeAuthenticatedRequest(
      `/v3/analytics/${encodeURIComponent(profileId)}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(profileData),
      }
    );
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to update analytics profile: ${response.status} - ${errorText}`);
    }
    return await response.json();
  }

  async deleteAnalyticsProfile(profileId: string): Promise<void> {
    const response = await this.makeAuthenticatedRequest(
      `/v3/analytics/${encodeURIComponent(profileId)}`,
      {
        method: 'DELETE',
      }
    );
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to delete analytics profile: ${response.status} - ${errorText}`);
    }
  }

  /**
   * Get all positioning profiles
   * Endpoint: GET /v3/positioning
   */
  async getPositioningProfiles(): Promise<any[]> {
    try {
      logger.log('[API] Fetching positioning profiles');
      const response = await this.makeAuthenticatedRequest('/v3/positioning', {}, 10000);

      if (!response.ok) {
        logger.warn(`Positioning profiles API returned ${response.status}`);
        return [];
      }

      const data = await response.json();
      logger.log(`[API] ✓ Loaded ${data?.length || 0} positioning profiles`);
      return data || [];
    } catch (error) {
      logger.error('[API] Failed to fetch positioning profiles:', error);
      return [];
    }
  }

  async createPositioningProfile(profileData: any): Promise<any> {
    const response = await this.makeAuthenticatedRequest('/v3/positioning', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(profileData),
    });
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to create positioning profile: ${response.status} - ${errorText}`);
    }
    return await response.json();
  }

  async updatePositioningProfile(profileId: string, profileData: any): Promise<any> {
    const response = await this.makeAuthenticatedRequest(
      `/v3/positioning/${encodeURIComponent(profileId)}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(profileData),
      }
    );
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to update positioning profile: ${response.status} - ${errorText}`);
    }
    return await response.json();
  }

  async deletePositioningProfile(profileId: string): Promise<void> {
    const response = await this.makeAuthenticatedRequest(
      `/v3/positioning/${encodeURIComponent(profileId)}`,
      {
        method: 'DELETE',
      }
    );
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to delete positioning profile: ${response.status} - ${errorText}`);
    }
  }

  /**
   * Get all mesh points
   * Endpoint: GET /v3/meshpoints
   */
  async getMeshPoints(): Promise<any[]> {
    try {
      logger.log('[API] Fetching mesh points');
      const response = await this.makeAuthenticatedRequest('/v3/meshpoints', {}, 10000);

      if (!response.ok) {
        logger.warn(`Mesh points API returned ${response.status}`);
        return [];
      }

      const data = await response.json();
      logger.log(`[API] ✓ Loaded ${data?.length || 0} mesh points`);
      return data || [];
    } catch (error) {
      logger.error('[API] Failed to fetch mesh points:', error);
      return [];
    }
  }

  async createMeshPoint(data: any): Promise<any> {
    const response = await this.makeAuthenticatedRequest('/v3/meshpoints', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to create meshpoint: ${response.status} - ${errorText}`);
    }
    return await response.json();
  }

  async updateMeshPoint(meshpointId: string, data: any): Promise<any> {
    const response = await this.makeAuthenticatedRequest(
      `/v3/meshpoints/${encodeURIComponent(meshpointId)}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      }
    );
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to update meshpoint: ${response.status} - ${errorText}`);
    }
    return await response.json();
  }

  async deleteMeshPoint(meshpointId: string): Promise<void> {
    const response = await this.makeAuthenticatedRequest(
      `/v3/meshpoints/${encodeURIComponent(meshpointId)}`,
      {
        method: 'DELETE',
      }
    );
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to delete meshpoint: ${response.status} - ${errorText}`);
    }
  }

  /**
   * Get audit logs
   * Endpoint: GET /v1/auditlogs
   */
  async getAuditLogs(startTime?: number, endTime?: number): Promise<any[]> {
    try {
      let endpoint = '/v1/auditlogs';
      const params: string[] = [];
      if (startTime) params.push(`startTime=${startTime}`);
      if (endTime) params.push(`endTime=${endTime}`);
      if (params.length > 0) endpoint += '?' + params.join('&');

      logger.log('[API] Fetching audit logs');
      const response = await this.makeAuthenticatedRequest(endpoint, {}, 15000);

      if (!response.ok) {
        logger.warn(`Audit logs API returned ${response.status}`);
        return [];
      }

      const data = await response.json();
      logger.log(`[API] ✓ Loaded ${data?.length || 0} audit logs`);
      return data || [];
    } catch (error) {
      logger.error('[API] Failed to fetch audit logs:', error);
      return [];
    }
  }

  /**
   * Get rate limiters
   * Endpoint: GET /v1/ratelimiters
   */
  async getRateLimiters(): Promise<any[]> {
    try {
      logger.log('[API] Fetching rate limiters');
      const response = await this.makeAuthenticatedRequest('/v1/ratelimiters', {}, 10000);

      if (!response.ok) {
        logger.warn(`Rate limiters API returned ${response.status}`);
        return [];
      }

      const data = await response.json();
      logger.log(`[API] ✓ Loaded ${data?.length || 0} rate limiters`);
      return data || [];
    } catch (error) {
      logger.error('[API] Failed to fetch rate limiters:', error);
      return [];
    }
  }

  async createRateLimiter(data: any): Promise<any> {
    const response = await this.makeAuthenticatedRequest('/v1/ratelimiters', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to create rate limiter: ${response.status} - ${errorText}`);
    }
    return await response.json();
  }

  async updateRateLimiter(rateLimiterId: string, data: any): Promise<any> {
    const response = await this.makeAuthenticatedRequest(
      `/v1/ratelimiters/${encodeURIComponent(rateLimiterId)}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      }
    );
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to update rate limiter: ${response.status} - ${errorText}`);
    }
    return await response.json();
  }

  async deleteRateLimiter(rateLimiterId: string): Promise<void> {
    const response = await this.makeAuthenticatedRequest(
      `/v1/ratelimiters/${encodeURIComponent(rateLimiterId)}`,
      {
        method: 'DELETE',
      }
    );
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to delete rate limiter: ${response.status} - ${errorText}`);
    }
  }

  /**
   * Get CoS (Class of Service) profiles
   * Endpoint: GET /v1/cos
   */
  async getCoSProfiles(): Promise<any[]> {
    try {
      logger.log('[API] Fetching CoS profiles');
      const response = await this.makeAuthenticatedRequest('/v1/cos', {}, 10000);

      if (!response.ok) {
        logger.warn(`CoS profiles API returned ${response.status}`);
        return [];
      }

      const data = await response.json();
      logger.log(`[API] ✓ Loaded ${data?.length || 0} CoS profiles`);
      return data || [];
    } catch (error) {
      logger.error('[API] Failed to fetch CoS profiles:', error);
      return [];
    }
  }

  async createCoSProfile(profileData: any): Promise<any> {
    const response = await this.makeAuthenticatedRequest('/v1/cos', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(profileData),
    });
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to create CoS profile: ${response.status} - ${errorText}`);
    }
    return await response.json();
  }

  async updateCoSProfile(cosId: string, profileData: any): Promise<any> {
    const response = await this.makeAuthenticatedRequest(`/v1/cos/${encodeURIComponent(cosId)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(profileData),
    });
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to update CoS profile: ${response.status} - ${errorText}`);
    }
    return await response.json();
  }

  async deleteCoSProfile(cosId: string): Promise<void> {
    const response = await this.makeAuthenticatedRequest(`/v1/cos/${encodeURIComponent(cosId)}`, {
      method: 'DELETE',
    });
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to delete CoS profile: ${response.status} - ${errorText}`);
    }
  }

  // ==================== QUERY & ADVANCED FILTERING APIs ====================

  // ==================== LOCATION & POSITIONING APIs ====================

  /**
   * Get XLocation profiles
   * Endpoint: GET /v3/xlocation
   */
  async getXLocationProfiles(): Promise<any[]> {
    try {
      logger.log('[API] Fetching XLocation profiles');
      const response = await this.makeAuthenticatedRequest('/v3/xlocation', {}, 10000);

      if (!response.ok) {
        logger.warn(`XLocation profiles API returned ${response.status}`);
        return [];
      }

      const data = await response.json();
      logger.log(`[API] ✓ Loaded ${data?.length || 0} XLocation profiles`);
      return data || [];
    } catch (error) {
      logger.error('[API] Failed to fetch XLocation profiles:', error);
      return [];
    }
  }

  async createXLocationProfile(profileData: any): Promise<any> {
    const response = await this.makeAuthenticatedRequest('/v3/xlocation', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(profileData),
    });
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to create XLocation profile: ${response.status} - ${errorText}`);
    }
    return await response.json();
  }

  async updateXLocationProfile(profileId: string, profileData: any): Promise<any> {
    const response = await this.makeAuthenticatedRequest(
      `/v3/xlocation/${encodeURIComponent(profileId)}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(profileData),
      }
    );
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to update XLocation profile: ${response.status} - ${errorText}`);
    }
    return await response.json();
  }

  async deleteXLocationProfile(profileId: string): Promise<void> {
    const response = await this.makeAuthenticatedRequest(
      `/v3/xlocation/${encodeURIComponent(profileId)}`,
      {
        method: 'DELETE',
      }
    );
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to delete XLocation profile: ${response.status} - ${errorText}`);
    }
  }

  // ==================== DEVICE MANAGEMENT APIs ====================

  // ==================== GUEST & AAA POLICY APIs ====================

  /**
   * Get eGuest profiles
   * Endpoint: GET /v1/eguest
   */
  async getEGuestProfiles(): Promise<any[]> {
    try {
      logger.log('[API] Fetching eGuest profiles');
      const response = await this.makeAuthenticatedRequest('/v1/eguest', {}, 10000);

      if (!response.ok) {
        logger.warn(`eGuest profiles API returned ${response.status}`);
        return [];
      }

      const data = await response.json();
      logger.log(`[API] ✓ Loaded ${data?.length || 0} eGuest profiles`);
      return data || [];
    } catch (error) {
      logger.error('[API] Failed to fetch eGuest profiles:', error);
      return [];
    }
  }

  /**
   * Create a new eGuest portal profile
   * Endpoint: POST /v1/eguest
   */
  async createEGuestProfile(profileData: any): Promise<any> {
    try {
      logger.log('[API] Creating eGuest profile');
      const response = await this.makeAuthenticatedRequest(
        '/v1/eguest',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(profileData),
        },
        15000
      );

      if (!response.ok) {
        throw new Error(`eGuest creation failed: ${response.status}`);
      }

      const data = await response.json();
      logger.log('[API] ✓ eGuest profile created');
      return data;
    } catch (error) {
      logger.error('[API] Failed to create eGuest profile:', error);
      throw error;
    }
  }

  /**
   * Update an eGuest portal profile
   * Endpoint: PUT /v1/eguest/{eguestId}
   */
  async updateEGuestProfile(eguestId: string, profileData: any): Promise<any> {
    try {
      const endpoint = `/v1/eguest/${encodeURIComponent(eguestId)}`;
      logger.log(`[API] Updating eGuest profile: ${eguestId}`);
      const response = await this.makeAuthenticatedRequest(
        endpoint,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(profileData),
        },
        15000
      );

      if (!response.ok) {
        throw new Error(`eGuest update failed: ${response.status}`);
      }

      const data = await response.json();
      logger.log('[API] ✓ eGuest profile updated');
      return data;
    } catch (error) {
      logger.error('[API] Failed to update eGuest profile:', error);
      throw error;
    }
  }

  /**
   * Delete an eGuest portal profile
   * Endpoint: DELETE /v1/eguest/{eguestId}
   */
  async deleteEGuestProfile(eguestId: string): Promise<void> {
    try {
      const endpoint = `/v1/eguest/${encodeURIComponent(eguestId)}`;
      logger.log(`[API] Deleting eGuest profile: ${eguestId}`);
      const response = await this.makeAuthenticatedRequest(
        endpoint,
        {
          method: 'DELETE',
        },
        10000
      );

      if (!response.ok) {
        throw new Error(`eGuest deletion failed: ${response.status}`);
      }

      logger.log('[API] ✓ eGuest profile deleted');
    } catch (error) {
      logger.error('[API] Failed to delete eGuest profile:', error);
      throw error;
    }
  }

  /**
   * Create a new AAA policy
   * Endpoint: POST /v1/aaapolicy
   */
  async createAAAPolicy(policyData: any): Promise<any> {
    try {
      logger.log('[API] Creating AAA policy');
      const response = await this.makeAuthenticatedRequest(
        '/v1/aaapolicy',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(policyData),
        },
        15000
      );

      if (!response.ok) {
        throw new Error(`AAA policy creation failed: ${response.status}`);
      }

      const data = await response.json();
      logger.log('[API] ✓ AAA policy created');
      return data;
    } catch (error) {
      logger.error('[API] Failed to create AAA policy:', error);
      throw error;
    }
  }

  /**
   * Update a AAA policy
   * Endpoint: PUT /v1/aaapolicy/{id}
   */
  async updateAAAPolicy(policyId: string, policyData: any): Promise<any> {
    try {
      const endpoint = `/v1/aaapolicy/${encodeURIComponent(policyId)}`;
      logger.log(`[API] Updating AAA policy: ${policyId}`);
      const response = await this.makeAuthenticatedRequest(
        endpoint,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(policyData),
        },
        15000
      );

      if (!response.ok) {
        throw new Error(`AAA policy update failed: ${response.status}`);
      }

      const data = await response.json();
      logger.log('[API] ✓ AAA policy updated');
      return data;
    } catch (error) {
      logger.error('[API] Failed to update AAA policy:', error);
      throw error;
    }
  }

  /**
   * Delete a AAA policy
   * Endpoint: DELETE /v1/aaapolicy/{id}
   */
  async deleteAAAPolicy(policyId: string): Promise<void> {
    try {
      const endpoint = `/v1/aaapolicy/${encodeURIComponent(policyId)}`;
      logger.log(`[API] Deleting AAA policy: ${policyId}`);
      const response = await this.makeAuthenticatedRequest(
        endpoint,
        {
          method: 'DELETE',
        },
        10000
      );

      if (!response.ok) {
        throw new Error(`AAA policy deletion failed: ${response.status}`);
      }

      logger.log('[API] ✓ AAA policy deleted');
    } catch (error) {
      logger.error('[API] Failed to delete AAA policy:', error);
      throw error;
    }
  }

  /**
   * Get AAA policies
   * Endpoint: GET /v1/aaapolicy
   */
  async getAAAPolicies(): Promise<any[]> {
    try {
      logger.log('[API] Fetching AAA policies');
      const response = await this.makeAuthenticatedRequest('/v1/aaapolicy', {}, 10000);

      if (!response.ok) {
        logger.warn(`AAA policies API returned ${response.status}`);
        return [];
      }

      const data = await response.json();
      logger.log(`[API] ✓ Loaded ${data?.length || 0} AAA policies`);
      return data || [];
    } catch (error) {
      logger.error('[API] Failed to fetch AAA policies:', error);
      return [];
    }
  }

  // ==================== ADMINISTRATIVE APIs ====================

  // ==================== REPORTING & SCHEDULING APIs ====================

  // ==================== BEST PRACTICES & WORKFLOW APIs ====================

  /**
   * Get global settings
   * Endpoint: GET /v1/globalsettings
   */
  async getGlobalSettings(): Promise<any> {
    try {
      logger.log('[API] Fetching global settings');
      const response = await this.makeAuthenticatedRequest('/v1/globalsettings', {}, 10000);

      if (!response.ok) {
        logger.warn(`Global settings API returned ${response.status}`);
        return null;
      }

      const data = await response.json();
      logger.log('[API] ✓ Loaded global settings');
      return data;
    } catch (error) {
      logger.error('[API] Failed to fetch global settings:', error);
      return null;
    }
  }

  /**
   * Get access control configuration
   * Endpoint: GET /v1/accesscontrol
   */
  async getAccessControl(): Promise<any> {
    try {
      logger.log('[API] Fetching access control configuration');
      const response = await this.makeAuthenticatedRequest('/v1/accesscontrol', {}, 10000);

      if (!response.ok) {
        logger.warn(`Access control API returned ${response.status}`);
        return null;
      }

      const data = await response.json();
      logger.log('[API] ✓ Loaded access control configuration');
      return data;
    } catch (error) {
      logger.error('[API] Failed to fetch access control configuration:', error);
      return null;
    }
  }

  async updateAccessControl(accessControlData: any): Promise<any> {
    const response = await this.makeAuthenticatedRequest('/v1/accesscontrol', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(accessControlData),
    });
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to update access control: ${response.status} - ${errorText}`);
    }
    return await response.json();
  }

  /**
   * Get RTLS profiles
   * Endpoint: GET /v1/rtlsprofile
   */
  async getRTLSProfiles(): Promise<any[]> {
    try {
      logger.log('[API] Fetching RTLS profiles');
      const response = await this.makeAuthenticatedRequest('/v1/rtlsprofile', {}, 10000);

      if (!response.ok) {
        logger.warn(`RTLS profiles API returned ${response.status}`);
        return [];
      }

      const data = await response.json();
      logger.log(`[API] ✓ Loaded ${data?.length || 0} RTLS profiles`);
      return data || [];
    } catch (error) {
      logger.error('[API] Failed to fetch RTLS profiles:', error);
      return [];
    }
  }

  async createRTLSProfile(profileData: any): Promise<any> {
    const response = await this.makeAuthenticatedRequest('/v1/rtlsprofile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(profileData),
    });
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to create RTLS profile: ${response.status} - ${errorText}`);
    }
    return await response.json();
  }

  async updateRTLSProfile(profileId: string, profileData: any): Promise<any> {
    const response = await this.makeAuthenticatedRequest(
      `/v1/rtlsprofile/${encodeURIComponent(profileId)}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(profileData),
      }
    );
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to update RTLS profile: ${response.status} - ${errorText}`);
    }
    return await response.json();
  }

  async deleteRTLSProfile(profileId: string): Promise<void> {
    const response = await this.makeAuthenticatedRequest(
      `/v1/rtlsprofile/${encodeURIComponent(profileId)}`,
      {
        method: 'DELETE',
      }
    );
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to delete RTLS profile: ${response.status} - ${errorText}`);
    }
  }

  // ==================== SPECIFIC AP OPERATION APIs ====================

  /**
   * Get all AP interface statistics
   * Endpoint: GET /v1/aps/ifstats
   */
  private _ifstatsBulkUnsupported = false;
  async getAllAPInterfaceStats(): Promise<any[]> {
    if (this._ifstatsBulkUnsupported) return [];
    try {
      logger.log('[API] Fetching all AP interface statistics');
      const response = await this.makeAuthenticatedRequest('/v1/aps/ifstats', {}, 15000);

      if (!response.ok) {
        logger.warn(
          `All AP interface stats API returned ${response.status} — disabling bulk ifstats for this session`
        );
        this._ifstatsBulkUnsupported = true;
        return [];
      }

      const data = await response.json();
      logger.log(`[API] ✓ Loaded interface stats for ${data?.length || 0} APs`);
      return data || [];
    } catch (error) {
      logger.error('[API] Failed to fetch all AP interface stats:', error);
      this._ifstatsBulkUnsupported = true;
      return [];
    }
  }

  /**
   * Get all AP interface statistics WITH RF data
   * Endpoint: GET /v1/aps/ifstats?rfStats=true
   *
   * Returns per-radio RF metrics including:
   * - rfqi: RF Quality Index (1-5 scale)
   * - chUtil: Channel utilization %
   * - interference: Interference %
   * - cochannel: Co-channel interference %
   * - noise: Noise floor in dBm
   * - clientCount: Number of clients on this radio
   */
  async getAPInterfaceStatsWithRF(): Promise<any[]> {
    try {
      logger.log('[API] Fetching AP interface statistics with RF data');
      const response = await this.makeAuthenticatedRequest(
        '/v1/aps/ifstats?rfStats=true',
        {},
        15000
      );

      if (!response.ok) {
        logger.warn(`AP ifstats with RF API returned ${response.status}`);
        return [];
      }

      const data = await response.json();
      logger.log(`[API] ✓ Loaded RF interface stats for ${data?.length || 0} APs`);
      return data || [];
    } catch (error) {
      logger.error('[API] Failed to fetch AP interface stats with RF:', error);
      return [];
    }
  }

  /**
   * Get AP software versions
   * Endpoint: GET /v1/aps/swversion
   */
  async getAPSoftwareVersions(): Promise<any[]> {
    try {
      logger.log('[API] Fetching AP upgrade image list');
      const response = await this.makeAuthenticatedRequest('/v1/aps/upgradeimagelist', {}, 10000);

      if (!response.ok) {
        logger.warn(`AP upgrade image list API returned ${response.status}`);
        return [];
      }

      const data = await response.json();
      // Response is a map: { "AP7612": ["image1.img", "image2.img"], ... }
      // Transform to flat list of unique version strings
      const versions: string[] = [];
      if (data && typeof data === 'object') {
        for (const images of Object.values(data)) {
          if (Array.isArray(images)) {
            for (const img of images) {
              if (typeof img === 'string' && !versions.includes(img)) {
                versions.push(img);
              }
            }
          }
        }
      }
      logger.log(`[API] ✓ Loaded ${versions.length} AP upgrade images`);
      return versions;
    } catch (error) {
      logger.error('[API] Failed to fetch AP upgrade images:', error);
      return [];
    }
  }

  /**
   * Get mesh point tree
   * Endpoint: GET /v3/meshpoints/tree/{meshpointId}
   */
  async getMeshPointTree(meshpointId: string): Promise<any> {
    try {
      const endpoint = `/v3/meshpoints/tree/${encodeURIComponent(meshpointId)}`;
      logger.log(`[API] Fetching mesh point tree for: ${meshpointId}`);
      const response = await this.makeAuthenticatedRequest(endpoint, {}, 10000);

      if (!response.ok) {
        logger.warn(`Mesh point tree API returned ${response.status}`);
        return null;
      }

      const data = await response.json();
      logger.log('[API] ✓ Loaded mesh point tree');
      return data;
    } catch (error) {
      logger.error(`[API] Failed to fetch mesh point tree for ${meshpointId}:`, error);
      return null;
    }
  }

  /**
   * Determine mesh role (BASE/RELAY) for each AP.
   *
   * Strategy 1 – native field: some API versions return `meshRole` directly on
   *   the AP object (values like "PORTAL", "BASE", "RELAY", "BACKHAUL").
   * Strategy 2 – meshpoints tree: fetch /v3/meshpoints and for each point walk
   *   the tree returned by /v3/meshpoints/tree/{id}.  Root node = BASE, every
   *   other node = RELAY.
   *
   * Returns a Map<serialNumber, 'BASE' | 'RELAY'>.
   * APs not in any mesh will have no entry in the map.
   */
  async getMeshAPRoles(aps: AccessPoint[]): Promise<Map<string, 'BASE' | 'RELAY'>> {
    const roles = new Map<string, 'BASE' | 'RELAY'>();

    // Strategy 1 – look for native field already present in AP objects
    for (const ap of aps) {
      const raw =
        (ap as any).meshRole ??
        (ap as any).apMeshRole ??
        (ap as any).meshMode ??
        (ap as any).meshNodeType ??
        null;
      if (raw) {
        const upper = String(raw).toUpperCase();
        if (
          upper.includes('PORTAL') ||
          upper.includes('BASE') ||
          upper.includes('ROOT') ||
          upper === 'WIRED'
        ) {
          roles.set(ap.serialNumber, 'BASE');
        } else if (upper.includes('RELAY') || upper.includes('BACKHAUL') || upper === 'WIRELESS') {
          roles.set(ap.serialNumber, 'RELAY');
        }
      }
    }

    // Strategy 2 – mesh point tree correlation
    try {
      const meshPoints = await this.getMeshPoints();
      if (meshPoints && meshPoints.length > 0) {
        logger.log(`[API] Correlating mesh roles from ${meshPoints.length} mesh point(s)`);
        // Log raw structure so we can learn the actual field names
        logger.log('[API] Raw mesh point sample:', JSON.stringify(meshPoints[0], null, 2));

        // Recursively walk any tree shape; try every plausible serial field name
        const extractSerial = (node: any): string | null =>
          node.apSerialNumber ??
          node.serialNumber ??
          node.apSerial ??
          node.serial ??
          node.ap_serial ??
          node.deviceSerial ??
          node.device_serial ??
          null;

        const walkTree = (node: any, isRoot: boolean) => {
          const serial = extractSerial(node);
          if (serial && !roles.has(serial)) {
            roles.set(serial, isRoot ? 'BASE' : 'RELAY');
          }
          // Also check nested role field
          const roleRaw = node.role ?? node.meshRole ?? node.nodeRole ?? null;
          if (serial && roleRaw) {
            const upper = String(roleRaw).toUpperCase();
            if (upper.includes('PORTAL') || upper.includes('BASE') || upper.includes('ROOT')) {
              roles.set(serial, 'BASE');
            } else if (upper.includes('RELAY') || upper.includes('BACKHAUL')) {
              roles.set(serial, 'RELAY');
            }
          }
          const children: any[] =
            node.children ??
            node.nodes ??
            node.relays ??
            node.meshNodes ??
            node.downstreamAps ??
            node.downStreamAps ??
            [];
          for (const child of children) {
            walkTree(child, false);
          }
        };

        // Also handle flat array: [{serial, role}, ...]
        const walkFlat = (items: any[]) => {
          for (const item of items) {
            const serial = extractSerial(item);
            const roleRaw = item.role ?? item.meshRole ?? item.nodeRole ?? null;
            if (serial && roleRaw) {
              const upper = String(roleRaw).toUpperCase();
              if (upper.includes('PORTAL') || upper.includes('BASE') || upper.includes('ROOT')) {
                if (!roles.has(serial)) roles.set(serial, 'BASE');
              } else if (upper.includes('RELAY') || upper.includes('BACKHAUL')) {
                if (!roles.has(serial)) roles.set(serial, 'RELAY');
              }
            }
          }
        };

        for (const mp of meshPoints) {
          const mpId: string | undefined = mp.id ?? mp.meshpointId ?? mp.meshPointId;

          // If the mesh point itself carries a serial, it is the root AP
          const rootSerial: string | undefined =
            mp.apSerialNumber ??
            mp.serialNumber ??
            mp.apSerial ??
            mp.rootSerialNumber ??
            mp.portalSerialNumber ??
            mp.portal?.serialNumber ??
            mp.portal?.apSerialNumber;
          if (rootSerial && !roles.has(rootSerial)) {
            roles.set(rootSerial, 'BASE');
          }

          if (mpId) {
            try {
              const tree = await this.getMeshPointTree(mpId);
              if (tree) {
                logger.log('[API] Raw mesh tree response:', JSON.stringify(tree, null, 2));
                if (Array.isArray(tree)) {
                  walkFlat(tree);
                  // First item with lowest hop count or index 0 is likely the root
                  if (tree.length > 0) walkTree(tree[0], true);
                  for (let i = 1; i < tree.length; i++) walkTree(tree[i], false);
                } else {
                  walkTree(tree, true);
                }
              }
            } catch {
              // non-fatal
            }
          }
        }
      }
    } catch (error) {
      logger.warn('[API] Mesh point tree correlation failed (non-fatal):', error);
    }

    // Strategy 3 – ethernet heuristic fallback
    // APs with at least one mesh point configured are candidates.
    // Among candidates: no valid wired uplink (all ports speedNA) → RELAY,
    // valid wired uplink → BASE.
    if (roles.size === 0 && aps.length > 0) {
      logger.log('[API] Tree yielded no roles — applying ethernet heuristic for mesh APs');
      const meshFeatureAPs = aps.filter((ap) => {
        const features: string[] = (ap as any).features ?? [];
        return features.some((f: string) => f === 'MESH' || f === 'MESHPOINT-BEACON');
      });
      logger.log(
        `[API] APs with MESH feature: ${meshFeatureAPs.map((a) => (a as any).apName || a.serialNumber).join(', ')}`
      );

      if (meshFeatureAPs.length > 0) {
        for (const ap of meshFeatureAPs) {
          const ports: any[] = (ap as any).ethPorts ?? [];
          const hasWiredUplink = ports.some((p: any) => {
            const spd: string = (p.speed ?? '').toLowerCase();
            return (
              spd && spd !== 'speedna' && spd !== 'na' && spd !== 'auto' && spd !== 'speedauto'
            );
          });
          roles.set(ap.serialNumber, hasWiredUplink ? 'BASE' : 'RELAY');
          logger.log(
            `[API] Heuristic: ${(ap as any).apName || ap.serialNumber} → ${hasWiredUplink ? 'BASE' : 'RELAY'} (ports: ${ports.map((p: any) => p.speed).join(', ')})`
          );
        }
      }
    }

    logger.log(
      `[API] Mesh role discovery complete: ${roles.size} APs identified (BASE: ${[...roles.values()].filter((v) => v === 'BASE').length}, RELAY: ${[...roles.values()].filter((v) => v === 'RELAY').length})`
    );
    return roles;
  }

  // ============================================================================
  // PLATFORM MANAGER APIs - System Management
  // ============================================================================

  /**
   * Get list of configuration backup files
   * Endpoint: GET /platformmanager/v1/configuration/backups
   */
  async getConfigurationBackups(): Promise<any[]> {
    try {
      const endpoint = '/platformmanager/v1/configuration/backups';
      logger.log('[API] Fetching configuration backups');
      const response = await this.makeAuthenticatedRequest(endpoint, {}, 15000);

      if (!response.ok) {
        logger.warn(`Configuration backups API returned ${response.status}`);
        return [];
      }

      const data = await response.json();
      logger.log(`[API] ✓ Loaded ${data?.length || 0} backup files`);
      return data || [];
    } catch (error) {
      logger.error('[API] Failed to fetch configuration backups:', error);
      return [];
    }
  }

  /**
   * Create a new configuration backup
   * Endpoint: POST /platformmanager/v1/configuration/backup
   */
  async createConfigurationBackup(filename?: string): Promise<any> {
    try {
      const endpoint = '/platformmanager/v1/configuration/backup';
      logger.log('[API] Creating configuration backup');
      const response = await this.makeAuthenticatedRequest(
        endpoint,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filename: filename || `backup-${Date.now()}.zip` }),
        },
        30000
      );

      if (!response.ok) {
        throw new Error(`Backup creation failed: ${response.status}`);
      }

      const data = await response.json();
      logger.log('[API] ✓ Configuration backup created');
      return data;
    } catch (error) {
      logger.error('[API] Failed to create configuration backup:', error);
      throw error;
    }
  }

  /**
   * Restore configuration from backup
   * Endpoint: POST /platformmanager/v1/configuration/restore
   */
  async restoreConfiguration(filename: string): Promise<any> {
    try {
      const endpoint = '/platformmanager/v1/configuration/restore';
      logger.log(`[API] Restoring configuration from: ${filename}`);
      const response = await this.makeAuthenticatedRequest(
        endpoint,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filename }),
        },
        60000
      );

      if (!response.ok) {
        throw new Error(`Configuration restore failed: ${response.status}`);
      }

      const data = await response.json();
      logger.log('[API] ✓ Configuration restored');
      return data;
    } catch (error) {
      logger.error('[API] Failed to restore configuration:', error);
      throw error;
    }
  }

  /**
   * Download configuration backup file
   * Endpoint: GET /platformmanager/v1/configuration/download/{filename}
   */
  async downloadConfigurationBackup(filename: string): Promise<Blob> {
    try {
      const endpoint = `/platformmanager/v1/configuration/download/${encodeURIComponent(filename)}`;
      logger.log(`[API] Downloading configuration backup: ${filename}`);
      const response = await this.makeAuthenticatedRequest(endpoint, {}, 60000);

      if (!response.ok) {
        throw new Error(`Backup download failed: ${response.status}`);
      }

      const blob = await response.blob();
      logger.log('[API] ✓ Configuration backup downloaded');
      return blob;
    } catch (error) {
      logger.error('[API] Failed to download configuration backup:', error);
      throw error;
    }
  }

  /**
   * Get license information
   * Endpoint: GET /platformmanager/v1/license/info
   */
  async getLicenseInfo(): Promise<any> {
    try {
      const endpoint = '/platformmanager/v1/license/info';
      logger.log('[API] Fetching license information');
      const response = await this.makeAuthenticatedRequest(endpoint, {}, 10000);

      if (!response.ok) {
        logger.warn(`License info API returned ${response.status}`);
        return null;
      }

      const data = await response.json();
      logger.log('[API] ✓ Loaded license information');
      return data;
    } catch (error) {
      logger.error('[API] Failed to fetch license info:', error);
      return null;
    }
  }

  /**
   * Get license usage statistics
   * Endpoint: GET /platformmanager/v1/license/usage
   */
  async getLicenseUsage(): Promise<any> {
    try {
      const endpoint = '/platformmanager/v1/license/usage';
      logger.log('[API] Fetching license usage');
      const response = await this.makeAuthenticatedRequest(endpoint, {}, 10000);

      if (!response.ok) {
        logger.warn(`License usage API returned ${response.status}`);
        return null;
      }

      const data = await response.json();
      logger.log('[API] ✓ Loaded license usage');
      return data;
    } catch (error) {
      logger.error('[API] Failed to fetch license usage:', error);
      return null;
    }
  }

  /**
   * Install a new license
   * Endpoint: POST /platformmanager/v1/license/install
   */
  async installLicense(licenseKey: string): Promise<any> {
    try {
      const endpoint = '/platformmanager/v1/license/install';
      logger.log('[API] Installing license');
      const response = await this.makeAuthenticatedRequest(
        endpoint,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ licenseKey }),
        },
        20000
      );

      if (!response.ok) {
        throw new Error(`License installation failed: ${response.status}`);
      }

      const data = await response.json();
      logger.log('[API] ✓ License installed');
      return data;
    } catch (error) {
      logger.error('[API] Failed to install license:', error);
      throw error;
    }
  }

  /**
   * Get flash memory files
   * Endpoint: GET /platformmanager/v1/flash/files
   */
  async getFlashFiles(): Promise<any[]> {
    try {
      const endpoint = '/platformmanager/v1/flash/files';
      logger.log('[API] Fetching flash memory files');
      const response = await this.makeAuthenticatedRequest(endpoint, {}, 10000);

      if (!response.ok) {
        logger.warn(`Flash files API returned ${response.status}`);
        return [];
      }

      const data = await response.json();
      logger.log(`[API] ✓ Loaded ${data?.length || 0} flash files`);
      return data || [];
    } catch (error) {
      logger.error('[API] Failed to fetch flash files:', error);
      return [];
    }
  }

  /**
   * Get flash memory usage
   * Endpoint: GET /platformmanager/v1/flash/usage
   */
  async getFlashUsage(): Promise<any> {
    try {
      const endpoint = '/platformmanager/v1/flash/usage';
      logger.log('[API] Fetching flash memory usage');
      const response = await this.makeAuthenticatedRequest(endpoint, {}, 10000);

      if (!response.ok) {
        logger.warn(`Flash usage API returned ${response.status}`);
        return null;
      }

      const data = await response.json();
      logger.log('[API] ✓ Loaded flash memory usage');
      return data;
    } catch (error) {
      logger.error('[API] Failed to fetch flash usage:', error);
      return null;
    }
  }

  /**
   * Delete a flash memory file
   * Endpoint: DELETE /platformmanager/v1/flash/files/{filename}
   */
  async deleteFlashFile(filename: string): Promise<void> {
    try {
      const endpoint = `/platformmanager/v1/flash/files/${encodeURIComponent(filename)}`;
      logger.log(`[API] Deleting flash file: ${filename}`);
      const response = await this.makeAuthenticatedRequest(
        endpoint,
        {
          method: 'DELETE',
        },
        15000
      );

      if (!response.ok) {
        throw new Error(`Flash file deletion failed: ${response.status}`);
      }

      logger.log('[API] ✓ Flash file deleted');
    } catch (error) {
      logger.error('[API] Failed to delete flash file:', error);
      throw error;
    }
  }

  // ==================== OS ONE SYSTEM INFORMATION APIs ====================

  /**
   * OS ONE System Information
   * Endpoint: GET /platformmanager/v1/reports/systeminformation
   * Returns CPU utilization, memory usage, disk usage, port states, external services
   */
  async getOSOneSystemInfo(): Promise<OSOneSystemInfo | null> {
    try {
      const noCache = Date.now();
      const endpoint = `/platformmanager/v1/reports/systeminformation?noCache=${noCache}`;
      logger.log('[API] Fetching OS ONE system information');
      const response = await this.makeAuthenticatedRequest(endpoint, {}, 15000);

      if (!response.ok) {
        logger.warn(`OS ONE system info API returned ${response.status}`);
        return null;
      }

      const data = await response.json();
      logger.log('[API] ✓ Loaded OS ONE system information');

      // Parse the text-based result
      return this.parseOSOneSystemInfo(data);
    } catch (error) {
      logger.error('[API] Failed to fetch OS ONE system info:', error);
      return null;
    }
  }

  /**
   * OS ONE Manufacturing Information
   * Endpoint: GET /platformmanager/v1/reports/manufacturinginformation
   * Returns model, software versions, CPU type, MAC addresses, etc.
   */
  async getOSOneManufacturingInfo(): Promise<OSOneManufacturingInfo | null> {
    try {
      const noCache = Date.now();
      const endpoint = `/platformmanager/v1/reports/manufacturinginformation?noCache=${noCache}`;
      logger.log('[API] Fetching OS ONE manufacturing information');
      const response = await this.makeAuthenticatedRequest(endpoint, {}, 15000);

      if (!response.ok) {
        logger.warn(`OS ONE manufacturing info API returned ${response.status}`);
        return null;
      }

      const data = await response.json();
      logger.log('[API] ✓ Loaded OS ONE manufacturing information');

      // Parse the text-based result
      return this.parseOSOneManufacturingInfo(data);
    } catch (error) {
      logger.error('[API] Failed to fetch OS ONE manufacturing info:', error);
      return null;
    }
  }

  /**
   * Get complete OS ONE information (system + manufacturing)
   */
  async getOSOneInfo(): Promise<OSOneInfo | null> {
    try {
      const [systemInfo, manufacturingInfo] = await Promise.all([
        this.getOSOneSystemInfo(),
        this.getOSOneManufacturingInfo(),
      ]);

      if (!systemInfo && !manufacturingInfo) {
        return null;
      }

      return {
        system: systemInfo,
        manufacturing: manufacturingInfo,
        timestamp: Date.now(),
      };
    } catch (error) {
      logger.error('[API] Failed to fetch complete OS ONE info:', error);
      return null;
    }
  }

  /**
   * Resolve the active controller's identity (hostname + Locking ID) from
   * /system/info. Live fetch only — never persisted. Falls back the hostname
   * to the controller URL host, and reports 'unreachable' on failure.
   *
   * @param controllerBaseUrl Optional explicit controller base URL (e.g. a
   *   non-active Site Group's controller_url). Used only to derive the host
   *   fallback; the underlying calls use the current API base URL.
   */
  async getControllerIdentity(controllerBaseUrl?: string): Promise<ControllerIdentity> {
    const hostFallback = (() => {
      try {
        return controllerBaseUrl ? new URL(controllerBaseUrl).hostname : '';
      } catch {
        return controllerBaseUrl ?? '';
      }
    })();

    try {
      const info = await this.getOSOneInfo();
      const hostname = info?.system?.hostName?.trim() || hostFallback;
      const lockingId = info?.manufacturing?.lockingId?.trim() || '';
      return {
        hostname,
        lockingId,
        fetchedAt: new Date().toISOString(),
        status: 'ok',
      };
    } catch (error) {
      logger.error('[API] getControllerIdentity failed:', error);
      return {
        hostname: hostFallback,
        lockingId: '',
        fetchedAt: new Date().toISOString(),
        status: 'unreachable',
      };
    }
  }

  /**
   * Parse OS ONE system information from text response
   */
  private parseOSOneSystemInfo(data: any): OSOneSystemInfo {
    const result = data?.result?.result || data?.result || '';
    const parsed: OSOneSystemInfo = {
      raw: result,
      externalServices: data?.externalServices || [],
      lastUpgrade: data?.lastUpgrade,
      sysUptime: data?.sysUptime,
      uptime: '',
      cpuUtilization: 0,
      memoryFreePercent: 0,
      diskPartitions: [],
      ports: [],
    };

    // Parse uptime
    const uptimeMatch = result.match(/System Up Time:\s*(.+)/);
    if (uptimeMatch) {
      parsed.uptime = uptimeMatch[1].trim();
    }

    // Parse CPU utilization
    const cpuMatch = result.match(/CPU Utilization:\s*([\d.]+)/);
    if (cpuMatch) {
      parsed.cpuUtilization = parseFloat(cpuMatch[1]);
    }

    // Parse memory free
    const memMatch = result.match(/Free:\s*(\d+)\s*%/);
    if (memMatch) {
      parsed.memoryFreePercent = parseInt(memMatch[1], 10);
    }

    // Parse disk partitions
    const diskRegex = /^\s*(\w+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)%\s*$/gm;
    let diskMatch;
    while ((diskMatch = diskRegex.exec(result)) !== null) {
      parsed.diskPartitions.push({
        name: diskMatch[1],
        totalSpace: parseInt(diskMatch[2], 10),
        used: parseInt(diskMatch[3], 10),
        available: parseInt(diskMatch[4], 10),
        usePercent: parseInt(diskMatch[5], 10),
      });
    }

    // Parse port interfaces
    const portRegex = /Port(\d+) Interface:[\s\S]*?Interface State:\s*(\w+),\s*(\d+)Mbps/g;
    let portMatch;
    while ((portMatch = portRegex.exec(result)) !== null) {
      parsed.ports.push({
        port: parseInt(portMatch[1], 10),
        state: portMatch[2],
        speed: parseInt(portMatch[3], 10),
      });
    }

    // Parse host name
    const hostMatch = result.match(/Host Name:\s*(.+)/i);
    if (hostMatch) {
      parsed.hostName = hostMatch[1].trim();
    }

    return parsed;
  }

  /**
   * Parse OS ONE manufacturing information from text response
   */
  private parseOSOneManufacturingInfo(data: any): OSOneManufacturingInfo {
    const result = data?.result || '';
    const parsed: OSOneManufacturingInfo = {
      raw: result,
    };

    // Parse key-value pairs
    const patterns: Record<string, RegExp> = {
      smxVersion: /SMX Version:\s*(.+)/,
      guiVersion: /GUI Version:\s*(.+)/,
      nacVersion: /NAC Version:\s*(.+)/,
      softwareVersion: /Software Version:\s*(.+)/,
      model: /Model:\s*(.+)/,
      cpuType: /CPU Type:\s*(.+)/,
      cpuFrequency: /CPU Frequency \(MHz\):\s*([\d.]+)/,
      numberOfCpus: /Number of CPUs:\s*(\d+)/,
      totalMemory: /Total Memory:\s*(\d+)\s*KB/,
      hwEncryption: /HW Encryption Support:\s*(\w+)/,
      lan1Mac: /LAN 1\s+MAC address:\s*([0-9A-Fa-f:]+)/,
      lan2Mac: /LAN 2\s+MAC address:\s*([0-9A-Fa-f:]+)/,
      adminMac: /ADMIN\s+MAC address:\s*([0-9A-Fa-f:]+)/,
      lockingId: /Locking ID:\s*(.+)/,
    };

    for (const [key, regex] of Object.entries(patterns)) {
      const match = result.match(regex);
      if (match) {
        const value = match[1].trim();
        if (key === 'cpuFrequency') {
          (parsed as any)[key] = parseFloat(value);
        } else if (key === 'numberOfCpus' || key === 'totalMemory') {
          (parsed as any)[key] = parseInt(value, 10);
        } else if (key === 'hwEncryption') {
          (parsed as any)[key] = value.toLowerCase() === 'yes';
        } else {
          (parsed as any)[key] = value;
        }
      }
    }

    return parsed;
  }

  /**
   * Execute network ping test
   * Endpoint: POST /platformmanager/v1/network/ping
   */
  async networkPing(host: string, count?: number): Promise<any> {
    try {
      const endpoint = '/platformmanager/v1/network/ping';
      logger.log(`[API] Pinging host: ${host}`);
      const response = await this.makeAuthenticatedRequest(
        endpoint,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ host, count: count || 4 }),
        },
        30000
      );

      if (!response.ok) {
        throw new Error(`Ping failed: ${response.status}`);
      }

      const data = await response.json();
      logger.log('[API] ✓ Ping completed');
      return data;
    } catch (error) {
      logger.error('[API] Failed to execute ping:', error);
      throw error;
    }
  }

  /**
   * Execute network traceroute test
   * Endpoint: POST /platformmanager/v1/network/traceroute
   */
  async networkTraceroute(host: string): Promise<any> {
    try {
      const endpoint = '/platformmanager/v1/network/traceroute';
      logger.log(`[API] Traceroute to host: ${host}`);
      const response = await this.makeAuthenticatedRequest(
        endpoint,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ host }),
        },
        60000
      );

      if (!response.ok) {
        throw new Error(`Traceroute failed: ${response.status}`);
      }

      const data = await response.json();
      logger.log('[API] ✓ Traceroute completed');
      return data;
    } catch (error) {
      logger.error('[API] Failed to execute traceroute:', error);
      throw error;
    }
  }

  /**
   * Execute DNS lookup test
   * Endpoint: POST /platformmanager/v1/network/dns
   */
  async networkDnsLookup(hostname: string): Promise<any> {
    try {
      const endpoint = '/platformmanager/v1/network/dns';
      logger.log(`[API] DNS lookup for: ${hostname}`);
      const response = await this.makeAuthenticatedRequest(
        endpoint,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ hostname }),
        },
        15000
      );

      if (!response.ok) {
        throw new Error(`DNS lookup failed: ${response.status}`);
      }

      const data = await response.json();
      logger.log('[API] ✓ DNS lookup completed');
      return data;
    } catch (error) {
      logger.error('[API] Failed to execute DNS lookup:', error);
      throw error;
    }
  }

  // ============================================================================
  // ACCESS POINT MANAGEMENT - Firmware & Adoption
  // ============================================================================

  /**
   * Upgrade AP software/firmware
   * Endpoint: POST /v1/accesspoints/software/upgrade
   */
  async upgradeAPSoftware(serialNumbers: string[], imageVersion: string): Promise<any> {
    try {
      const endpoint = `/v1/aps/upgrade?apImageName=${encodeURIComponent(imageVersion)}`;
      logger.log(`[API] Upgrading ${serialNumbers.length} APs to ${imageVersion}`);
      const response = await this.makeAuthenticatedRequest(
        endpoint,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ serialNumbers }),
        },
        30000
      );

      if (!response.ok) {
        throw new Error(`AP software upgrade failed: ${response.status}`);
      }

      logger.log('[API] ✓ AP software upgrade initiated');
      return { success: true };
    } catch (error) {
      logger.error('[API] Failed to upgrade AP software:', error);
      throw error;
    }
  }

  /**
   * Create/Schedule AP upgrade
   * Endpoint: PUT /v1/aps/upgradeschedule (ApUpgradeScheduleElement)
   */
  async createAPUpgradeSchedule(schedule: any): Promise<any> {
    try {
      const endpoint = '/v1/aps/upgradeschedule';
      logger.log('[API] Creating AP upgrade schedule');

      // Transform to ApUpgradeScheduleElement format
      const deviceInfo: Record<string, string> = {};
      if (schedule.deviceSerialNumbers && schedule.targetVersion) {
        for (const sn of schedule.deviceSerialNumbers) {
          deviceInfo[sn] = schedule.targetVersion;
        }
      }

      const body = {
        utcSecondsSinceEpoc: schedule.scheduledTime
          ? Math.floor(new Date(schedule.scheduledTime).getTime() / 1000)
          : null,
        deviceInfo,
      };

      const response = await this.makeAuthenticatedRequest(
        endpoint,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
        15000
      );

      if (!response.ok) {
        throw new Error(`Failed to create upgrade schedule: ${response.status}`);
      }

      logger.log('[API] ✓ Upgrade schedule created');
      return { success: true };
    } catch (error) {
      logger.error('[API] Failed to create AP upgrade schedule:', error);
      throw error;
    }
  }

  // =================================================================
  // ACCESS POINT MANAGEMENT OPERATIONS
  // =================================================================

  /**
   * Reboot an access point
   * Endpoint: POST /v1/aps/{serialNumber}/reboot
   */
  async rebootAP(serialNumber: string): Promise<void> {
    try {
      logger.log(`[API] Rebooting AP: ${serialNumber}`);

      // Try multiple possible endpoints
      const endpoints = [
        `/v1/aps/${encodeURIComponent(serialNumber)}/reboot`,
        `/v1/devices/${encodeURIComponent(serialNumber)}/reboot`,
        `/platformmanager/v1/devices/${encodeURIComponent(serialNumber)}/reboot`,
      ];

      for (const endpoint of endpoints) {
        try {
          const response = await this.makeAuthenticatedRequest(endpoint, { method: 'POST' }, 20000);

          if (response.ok) {
            logger.log('[API] ✓ AP reboot initiated');
            return;
          }
        } catch (err) {
          continue;
        }
      }

      throw new Error('AP reboot endpoint not available');
    } catch (error) {
      logger.error('[API] Failed to reboot AP:', error);
      throw error;
    }
  }

  /**
   * Release APs from this Gateway back to cloud (ExtremeCloud IQ) onboarding.
   *
   * Endpoint: PUT /v1/aps/releasetocloud  body {serialNumbers: string[]}
   * Contract taken from the gateway's own UI (device-data-factory `release`
   * / `releaseToCloud` $resource actions, both PUT aps/releasetocloud with a
   * serialNumbers array). A GET probe of the path on 192.168.100.12 returns
   * 405 Method Not Allowed, confirming the route exists for another verb.
   * Wired per controller spec, not live-fired (releasing a lab AP would eject
   * it from the Gateway).
   */
  async releaseAPsToCloud(serialNumbers: string[]): Promise<void> {
    if (serialNumbers.length === 0) return;
    logger.log(`[API] Releasing AP(s) to cloud: ${serialNumbers.join(', ')}`);
    const response = await this.makeAuthenticatedRequest(
      '/v1/aps/releasetocloud',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ serialNumbers }),
      },
      30000
    );
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`Release to cloud failed: ${response.status}${text ? ` - ${text}` : ''}`);
    }
    logger.log('[API] ✓ AP release to cloud initiated');
  }

  /**
   * Reset access point to factory defaults
   * Endpoint: POST /v1/aps/{serialNumber}/reset
   */
  async resetAPToDefault(serialNumber: string): Promise<void> {
    try {
      logger.log(`[API] Resetting AP to defaults: ${serialNumber}`);

      const endpoints = [
        `/v1/aps/${encodeURIComponent(serialNumber)}/reset`,
        `/v1/devices/${encodeURIComponent(serialNumber)}/reset`,
        `/platformmanager/v1/devices/${encodeURIComponent(serialNumber)}/factoryreset`,
      ];

      for (const endpoint of endpoints) {
        try {
          const response = await this.makeAuthenticatedRequest(endpoint, { method: 'POST' }, 20000);

          if (response.ok) {
            logger.log('[API] ✓ AP reset initiated');
            return;
          }
        } catch (err) {
          continue;
        }
      }

      throw new Error('AP reset endpoint not available');
    } catch (error) {
      logger.error('[API] Failed to reset AP:', error);
      throw error;
    }
  }

  /**
   * Assign access point to a site
   * Endpoint: PUT /v1/aps/{serialNumber}/site
   */
  async assignAPToSite(serialNumber: string, siteId: string): Promise<void> {
    try {
      logger.log(`[API] Assigning AP ${serialNumber} to site ${siteId}`);

      const endpoints = [
        `/v1/aps/${encodeURIComponent(serialNumber)}/site`,
        `/v1/devices/${encodeURIComponent(serialNumber)}/site`,
        `/v3/sites/${encodeURIComponent(siteId)}/devices`,
      ];

      for (const endpoint of endpoints) {
        try {
          const response = await this.makeAuthenticatedRequest(
            endpoint,
            {
              method: endpoint.includes('/sites/') ? 'POST' : 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ siteId, serialNumber }),
            },
            15000
          );

          if (response.ok) {
            logger.log('[API] ✓ AP assigned to site');
            return;
          }
        } catch (err) {
          continue;
        }
      }

      throw new Error('AP site assignment endpoint not available');
    } catch (error) {
      logger.error('[API] Failed to assign AP to site:', error);
      throw error;
    }
  }

  /**
   * Delete/remove an access point
   * Endpoint: DELETE /v1/aps/{serialNumber}
   */
  async deleteAP(serialNumber: string): Promise<void> {
    try {
      logger.log(`[API] Deleting AP: ${serialNumber}`);

      const endpoints = [
        `/v1/aps/${encodeURIComponent(serialNumber)}`,
        `/v1/devices/${encodeURIComponent(serialNumber)}`,
        `/platformmanager/v1/devices/${encodeURIComponent(serialNumber)}`,
      ];

      for (const endpoint of endpoints) {
        try {
          const response = await this.makeAuthenticatedRequest(
            endpoint,
            { method: 'DELETE' },
            15000
          );

          if (response.ok) {
            logger.log('[API] ✓ AP deleted');
            return;
          }
        } catch (err) {
          continue;
        }
      }

      throw new Error('AP delete endpoint not available');
    } catch (error) {
      logger.error('[API] Failed to delete AP:', error);
      throw error;
    }
  }

  /**
   * Upgrade access point firmware/image
   * Endpoint: POST /v1/aps/{serialNumber}/upgrade
   */
  async upgradeAPImage(serialNumber: string, imageVersion?: string): Promise<void> {
    try {
      logger.log(`[API] Upgrading AP firmware: ${serialNumber}`);

      const endpoints = [
        `/v1/aps/${encodeURIComponent(serialNumber)}/upgrade`,
        `/v1/devices/${encodeURIComponent(serialNumber)}/upgrade`,
        `/platformmanager/v1/firmware/upgrade`,
      ];

      for (const endpoint of endpoints) {
        try {
          const response = await this.makeAuthenticatedRequest(
            endpoint,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ serialNumber, imageVersion }),
            },
            30000 // Longer timeout for firmware operations
          );

          if (response.ok) {
            logger.log('[API] ✓ AP firmware upgrade initiated');
            return;
          }
        } catch (err) {
          continue;
        }
      }

      throw new Error('AP firmware upgrade endpoint not available');
    } catch (error) {
      logger.error('[API] Failed to upgrade AP firmware:', error);
      throw error;
    }
  }

  /**
   * Release access point to cloud
   * Endpoint: POST /v1/aps/{serialNumber}/releasetocloud
   */
  async releaseToCloud(serialNumber: string): Promise<void> {
    try {
      logger.log(`[API] Releasing AP to cloud: ${serialNumber}`);

      const endpoints = [
        `/v1/aps/${encodeURIComponent(serialNumber)}/releasetocloud`,
        `/v1/devices/${encodeURIComponent(serialNumber)}/release`,
        `/platformmanager/v1/devices/${encodeURIComponent(serialNumber)}/cloud`,
      ];

      for (const endpoint of endpoints) {
        try {
          const response = await this.makeAuthenticatedRequest(endpoint, { method: 'POST' }, 15000);

          if (response.ok) {
            logger.log('[API] ✓ AP released to cloud');
            return;
          }
        } catch (err) {
          continue;
        }
      }

      throw new Error('Release to cloud endpoint not available');
    } catch (error) {
      logger.error('[API] Failed to release AP to cloud:', error);
      throw error;
    }
  }

  /**
   * Generate Certificate Signing Request (CSR) for AP
   * Endpoint: POST /v1/aps/{serialNumber}/csr
   */
  async generateCSR(
    serialNumber: string,
    csrData?: {
      commonName?: string;
      organization?: string;
      country?: string;
    }
  ): Promise<{ csr: string }> {
    try {
      logger.log(`[API] Generating CSR for AP: ${serialNumber}`);

      const endpoints = [
        `/v1/aps/${encodeURIComponent(serialNumber)}/csr`,
        `/v1/devices/${encodeURIComponent(serialNumber)}/certificate/csr`,
        `/platformmanager/v1/certificates/csr`,
      ];

      for (const endpoint of endpoints) {
        try {
          const response = await this.makeAuthenticatedRequest(
            endpoint,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ serialNumber, ...csrData }),
            },
            15000
          );

          if (response.ok) {
            const data = await response.json();
            logger.log('[API] ✓ CSR generated');
            return data;
          }
        } catch (err) {
          continue;
        }
      }

      throw new Error('CSR generation endpoint not available');
    } catch (error) {
      logger.error('[API] Failed to generate CSR:', error);
      throw error;
    }
  }

  // ============================================================================
  // AP ADOPTION / REGISTRATION SETTINGS
  // XCC's actual adoption surface is the singleton /v1/aps/registration
  // document (EPB-125). The speculative /v1/adoption-rules probes that 404 on
  // every modern controller were removed 2026-09-01; prefer
  // services/configure/adoptionService for new code.
  // ============================================================================

  /**
   * Get AP adoption/registration settings.
   * Endpoint: GET /v1/aps/registration
   */
  async getApRegistrationSettings(): Promise<ApRegistrationSettings> {
    const response = await this.makeAuthenticatedRequest('/v1/aps/registration', {}, 10000);
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(
        `Failed to fetch AP registration settings: ${response.status} - ${errorText}`
      );
    }
    return (await response.json()) as ApRegistrationSettings;
  }

  /**
   * Update AP adoption/registration settings.
   * Endpoint: PUT /v1/aps/registration
   */
  async updateApRegistrationSettings(
    settings: ApRegistrationSettings
  ): Promise<ApRegistrationSettings> {
    const response = await this.makeAuthenticatedRequest(
      '/v1/aps/registration',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(settings),
      },
      20000
    );
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(
        `Failed to update AP registration settings: ${response.status} - ${errorText}`
      );
    }
    return (await response.json()) as ApRegistrationSettings;
  }

  // ============================================================================
  // CLIENT/STATION MANAGEMENT - Enhanced Control
  // ============================================================================

  /**
   * Block a client
   * Endpoint: POST /v1/stations/{mac}/block
   */
  async blockStation(macAddress: string, reason?: string): Promise<void> {
    try {
      const endpoint = `/v1/stations/${encodeURIComponent(macAddress)}/block`;
      logger.log(`[API] Blocking station: ${macAddress}`);
      const response = await this.makeAuthenticatedRequest(
        endpoint,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reason }),
        },
        10000
      );

      if (!response.ok) {
        throw new Error(`Station block failed: ${response.status}`);
      }

      logger.log('[API] ✓ Station blocked');
    } catch (error) {
      logger.error('[API] Failed to block station:', error);
      throw error;
    }
  }

  /**
   * Unblock a client
   * Endpoint: DELETE /v1/stations/{mac}/block
   */
  async unblockStation(macAddress: string): Promise<void> {
    try {
      const endpoint = `/v1/stations/${encodeURIComponent(macAddress)}/block`;
      logger.log(`[API] Unblocking station: ${macAddress}`);
      const response = await this.makeAuthenticatedRequest(
        endpoint,
        {
          method: 'DELETE',
        },
        10000
      );

      if (!response.ok) {
        throw new Error(`Station unblock failed: ${response.status}`);
      }

      logger.log('[API] ✓ Station unblocked');
    } catch (error) {
      logger.error('[API] Failed to unblock station:', error);
      throw error;
    }
  }

  // =================================================================
  // BULK STATION OPERATIONS
  // =================================================================

  /**
   * Bulk delete stations
   * Endpoint: DELETE /v1/stations (with body containing macAddresses array)
   */
  async bulkDeleteStations(macAddresses: string[]): Promise<void> {
    try {
      logger.log(`[API] Bulk deleting ${macAddresses.length} stations`);

      // Try multiple possible endpoints
      const endpoints = [
        { path: '/v1/stations/bulk/delete', method: 'POST' },
        { path: '/v1/stations', method: 'DELETE' },
        { path: '/v1/stations/delete', method: 'POST' },
      ];

      for (const endpoint of endpoints) {
        try {
          const response = await this.makeAuthenticatedRequest(
            endpoint.path,
            {
              method: endpoint.method,
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ macAddresses }),
            },
            15000
          );

          if (response.ok) {
            logger.log('[API] ✓ Bulk delete successful');
            return;
          }
        } catch (err) {
          continue;
        }
      }

      // If all endpoints fail, try individual deletes as fallback
      logger.warn('[API] Bulk delete endpoint unavailable, trying individual deletes');
      for (const mac of macAddresses) {
        try {
          const response = await this.makeAuthenticatedRequest(
            `/v1/stations/${encodeURIComponent(mac)}`,
            { method: 'DELETE' },
            10000
          );
          if (!response.ok) {
            logger.warn(`[API] Failed to delete station ${mac}: ${response.status}`);
          }
        } catch (err) {
          logger.warn(`[API] Failed to delete station ${mac}:`, err);
        }
      }
    } catch (error) {
      logger.error('[API] Failed to bulk delete stations:', error);
      throw error;
    }
  }

  /**
   * Bulk disassociate stations
   * Endpoint: POST /v1/stations/disassociate (with body containing macAddresses array)
   */
  async bulkDisassociateStations(macAddresses: string[]): Promise<void> {
    try {
      logger.log(`[API] Bulk disassociating ${macAddresses.length} stations`);

      // Try bulk endpoint first (already exists at line 2140)
      const response = await this.makeAuthenticatedRequest(
        '/v1/stations/disassociate',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ macAddresses }),
        },
        15000
      );

      if (response.ok) {
        logger.log('[API] ✓ Bulk disassociate successful');
        return;
      }

      // Fallback to individual disassociations
      logger.warn('[API] Bulk disassociate failed, trying individual operations');
      for (const mac of macAddresses) {
        try {
          const resp = await this.makeAuthenticatedRequest(
            `/v1/stations/${encodeURIComponent(mac)}/disassociate`,
            { method: 'POST' },
            10000
          );
          if (!resp.ok) {
            logger.warn(`[API] Failed to disassociate station ${mac}: ${resp.status}`);
          }
        } catch (err) {
          logger.warn(`[API] Failed to disassociate station ${mac}:`, err);
        }
      }
    } catch (error) {
      logger.error('[API] Failed to bulk disassociate stations:', error);
      throw error;
    }
  }

  /**
   * Bulk reauthenticate stations
   * Endpoint: POST /v1/stations/reauthenticate (with body containing macAddresses array)
   */
  async bulkReauthenticateStations(macAddresses: string[]): Promise<void> {
    try {
      logger.log(`[API] Bulk reauthenticating ${macAddresses.length} stations`);

      // Try bulk endpoint first
      const endpoints = ['/v1/stations/reauthenticate', '/v1/stations/bulk/reauthenticate'];

      for (const endpoint of endpoints) {
        try {
          const response = await this.makeAuthenticatedRequest(
            endpoint,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ macAddresses }),
            },
            15000
          );

          if (response.ok) {
            logger.log('[API] ✓ Bulk reauthenticate successful');
            return;
          }
        } catch (err) {
          continue;
        }
      }

      // Fallback to individual reauthentications
      logger.warn('[API] Bulk reauthenticate failed, trying individual operations');
      for (const mac of macAddresses) {
        try {
          await this.reauthenticateStation(mac);
        } catch (err) {
          logger.warn(`[API] Failed to reauthenticate station ${mac}:`, err);
        }
      }
    } catch (error) {
      logger.error('[API] Failed to bulk reauthenticate stations:', error);
      throw error;
    }
  }

  /**
   * Add station to group
   * Endpoint: POST /v1/stations/{mac}/groups (with groupId in body)
   */
  async addStationToGroup(macAddress: string, groupId: string): Promise<void> {
    try {
      logger.log(`[API] Adding station ${macAddress} to group ${groupId}`);

      // Try multiple possible endpoints
      const endpoints = [
        `/v1/stations/${encodeURIComponent(macAddress)}/groups`,
        `/v1/groups/${encodeURIComponent(groupId)}/stations`,
        `/v1/stations/${encodeURIComponent(macAddress)}/group`,
      ];

      for (const endpoint of endpoints) {
        try {
          const response = await this.makeAuthenticatedRequest(
            endpoint,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ groupId, macAddress }),
            },
            10000
          );

          if (response.ok) {
            logger.log('[API] ✓ Added station to group');
            return;
          }
        } catch (err) {
          continue;
        }
      }

      throw new Error('Station group management endpoint not available');
    } catch (error) {
      logger.error('[API] Failed to add station to group:', error);
      throw error;
    }
  }

  /**
   * Remove station from group
   * Endpoint: DELETE /v1/stations/{mac}/groups/{groupId}
   */
  async removeStationFromGroup(macAddress: string, groupId: string): Promise<void> {
    try {
      logger.log(`[API] Removing station ${macAddress} from group ${groupId}`);

      // Try multiple possible endpoints
      const endpoints = [
        `/v1/stations/${encodeURIComponent(macAddress)}/groups/${encodeURIComponent(groupId)}`,
        `/v1/groups/${encodeURIComponent(groupId)}/stations/${encodeURIComponent(macAddress)}`,
        `/v1/stations/${encodeURIComponent(macAddress)}/group/${encodeURIComponent(groupId)}`,
      ];

      for (const endpoint of endpoints) {
        try {
          const response = await this.makeAuthenticatedRequest(
            endpoint,
            { method: 'DELETE' },
            10000
          );

          if (response.ok) {
            logger.log('[API] ✓ Removed station from group');
            return;
          }
        } catch (err) {
          continue;
        }
      }

      throw new Error('Station group management endpoint not available');
    } catch (error) {
      logger.error('[API] Failed to remove station from group:', error);
      throw error;
    }
  }

  /**
   * Add station to allow list (MAC filtering)
   * Endpoint: POST /v1/stations/allowlist or /v1/macfilters/allow
   */
  async addStationToAllowList(macAddress: string, siteId?: string): Promise<void> {
    try {
      logger.log(`[API] Adding station ${macAddress} to allow list`);

      // Try multiple possible endpoints
      const endpoints = [
        '/v1/stations/allowlist',
        '/v1/macfilters/allow',
        '/v1/stations/whitelist', // Legacy naming
        '/v1/accesscontrol/allow',
      ];

      for (const endpoint of endpoints) {
        try {
          const response = await this.makeAuthenticatedRequest(
            endpoint,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ macAddress, siteId }),
            },
            10000
          );

          if (response.ok) {
            logger.log('[API] ✓ Added station to allow list');
            return;
          }
        } catch (err) {
          continue;
        }
      }

      throw new Error('MAC allow list endpoint not available');
    } catch (error) {
      logger.error('[API] Failed to add station to allow list:', error);
      throw error;
    }
  }

  /**
   * Add station to deny list (MAC filtering)
   * Endpoint: POST /v1/stations/denylist or /v1/macfilters/deny
   */
  async addStationToDenyList(macAddress: string, siteId?: string): Promise<void> {
    try {
      logger.log(`[API] Adding station ${macAddress} to deny list`);

      // Try multiple possible endpoints
      const endpoints = [
        '/v1/stations/denylist',
        '/v1/macfilters/deny',
        '/v1/stations/blacklist', // Legacy naming
        '/v1/accesscontrol/deny',
      ];

      for (const endpoint of endpoints) {
        try {
          const response = await this.makeAuthenticatedRequest(
            endpoint,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ macAddress, siteId }),
            },
            10000
          );

          if (response.ok) {
            logger.log('[API] ✓ Added station to deny list');
            return;
          }
        } catch (err) {
          continue;
        }
      }

      throw new Error('MAC deny list endpoint not available');
    } catch (error) {
      logger.error('[API] Failed to add station to deny list:', error);
      throw error;
    }
  }

  // ============================================================================
  // MONITORING & ANALYTICS - Events, Alarms, RF
  // ============================================================================

  /**
   * Get all alarms
   * Endpoint: GET /v1/alarms
   */
  async getAlarms(): Promise<any[]> {
    try {
      const endpoint = '/v1/alarms';
      logger.log('[API] Fetching alarms');
      const response = await this.makeAuthenticatedRequest(endpoint, {}, 15000);

      if (!response.ok) {
        logger.warn(`Alarms API returned ${response.status}`);
        return [];
      }

      const data = await response.json();
      logger.log(`[API] ✓ Loaded ${data?.length || 0} alarms`);
      return data || [];
    } catch (error) {
      logger.error('[API] Failed to fetch alarms:', error);
      return [];
    }
  }

  /**
   * Get active alarms
   * Endpoint: GET /v1/alarms/active
   */
  async getActiveAlarms(): Promise<any[]> {
    try {
      const endpoint = '/v1/alarms/active';
      logger.log('[API] Fetching active alarms');
      const response = await this.makeAuthenticatedRequest(endpoint, {}, 10000);

      if (!response.ok) {
        logger.warn(`Active alarms API returned ${response.status}`);
        return [];
      }

      const data = await response.json();
      logger.log(`[API] ✓ Loaded ${data?.length || 0} active alarms`);
      return data || [];
    } catch (error) {
      logger.error('[API] Failed to fetch active alarms:', error);
      return [];
    }
  }

  /**
   * Acknowledge an alarm
   * Endpoint: POST /v1/alarms/{id}/acknowledge
   */
  async acknowledgeAlarm(alarmId: string): Promise<void> {
    try {
      const endpoint = `/v1/alarms/${encodeURIComponent(alarmId)}/acknowledge`;
      logger.log(`[API] Acknowledging alarm: ${alarmId}`);
      const response = await this.makeAuthenticatedRequest(
        endpoint,
        {
          method: 'POST',
        },
        10000
      );

      if (!response.ok) {
        throw new Error(`Alarm acknowledgment failed: ${response.status}`);
      }

      logger.log('[API] ✓ Alarm acknowledged');
    } catch (error) {
      logger.error('[API] Failed to acknowledge alarm:', error);
      throw error;
    }
  }

  /**
   * Clear an alarm
   * Endpoint: POST /v1/alarms/{id}/clear
   */
  async clearAlarm(alarmId: string): Promise<void> {
    try {
      const endpoint = `/v1/alarms/${encodeURIComponent(alarmId)}/clear`;
      logger.log(`[API] Clearing alarm: ${alarmId}`);
      const response = await this.makeAuthenticatedRequest(
        endpoint,
        {
          method: 'POST',
        },
        10000
      );

      if (!response.ok) {
        throw new Error(`Alarm clear failed: ${response.status}`);
      }

      logger.log('[API] ✓ Alarm cleared');
    } catch (error) {
      logger.error('[API] Failed to clear alarm:', error);
      throw error;
    }
  }

  // ============================================================================
  // SECURITY - Rogue AP Detection & Threats
  // ============================================================================

  /**
   * Detect rogue access points
   * Endpoint: POST /v1/security/rogue-ap/detect
   */
  async detectRogueAPs(siteId?: string): Promise<any> {
    try {
      const endpoint = '/v1/security/rogue-ap/detect';
      logger.log('[API] Initiating rogue AP detection');
      const response = await this.makeAuthenticatedRequest(
        endpoint,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ siteId }),
        },
        30000
      );

      if (!response.ok) {
        throw new Error(`Rogue AP detection failed: ${response.status}`);
      }

      const data = await response.json();
      logger.log('[API] ✓ Rogue AP detection initiated');
      return data;
    } catch (error) {
      logger.error('[API] Failed to detect rogue APs:', error);
      throw error;
    }
  }

  /**
   * Get list of detected rogue APs
   * Endpoint: GET /v1/security/rogue-ap/list
   */
  async getRogueAPList(siteId?: string): Promise<any[]> {
    try {
      let endpoint = '/v1/security/rogue-ap/list';
      if (siteId) endpoint += `?siteId=${encodeURIComponent(siteId)}`;

      logger.log('[API] Fetching rogue AP list');
      const response = await this.makeAuthenticatedRequest(endpoint, {}, 15000);

      if (!response.ok) {
        logger.warn(`Rogue AP list API returned ${response.status}`);
        return [];
      }

      const data = await response.json();
      logger.log(`[API] ✓ Loaded ${data?.length || 0} rogue APs`);
      return data || [];
    } catch (error) {
      logger.error('[API] Failed to fetch rogue AP list:', error);
      return [];
    }
  }

  /**
   * Classify a rogue AP (friendly/malicious/unknown)
   * Endpoint: POST /v1/security/rogue-ap/{mac}/classify
   */
  async classifyRogueAP(
    macAddress: string,
    classification: 'friendly' | 'malicious' | 'unknown'
  ): Promise<void> {
    try {
      const endpoint = `/v1/security/rogue-ap/${encodeURIComponent(macAddress)}/classify`;
      logger.log(`[API] Classifying rogue AP: ${macAddress} as ${classification}`);
      const response = await this.makeAuthenticatedRequest(
        endpoint,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ classification }),
        },
        10000
      );

      if (!response.ok) {
        throw new Error(`Rogue AP classification failed: ${response.status}`);
      }

      logger.log('[API] ✓ Rogue AP classified');
    } catch (error) {
      logger.error('[API] Failed to classify rogue AP:', error);
      throw error;
    }
  }

  /**
   * Get security threats
   * Endpoint: GET /v1/security/threats
   */
  async getSecurityThreats(siteId?: string): Promise<any[]> {
    try {
      let endpoint = '/v1/security/threats';
      if (siteId) endpoint += `?siteId=${encodeURIComponent(siteId)}`;

      logger.log('[API] Fetching security threats');
      const response = await this.makeAuthenticatedRequest(endpoint, {}, 15000);

      if (!response.ok) {
        logger.warn(`Security threats API returned ${response.status}`);
        return [];
      }

      const data = await response.json();
      logger.log(`[API] ✓ Loaded ${data?.length || 0} security threats`);
      return data || [];
    } catch (error) {
      logger.error('[API] Failed to fetch security threats:', error);
      return [];
    }
  }

  // Guest account CRUD moved to the real CWP ledger (services/guestService.ts →
  // /api/v1/guests → OS-ONE-CWP). The old /v1/guests mock methods were removed
  // 2026-09-01 along with the server.js in-memory guestStore.

  // ============================================================================
  // QoS MANAGEMENT
  // ============================================================================

  // ============================================================================
  // APPLICATION MANAGER APIs
  // ============================================================================

  /**
   * Get installed applications
   * Endpoint: GET /appsmanager/v1/applications
   */
  async getApplications(): Promise<any[]> {
    try {
      const endpoint = '/appsmanager/v1/applications';
      logger.log('[API] Fetching applications');
      const response = await this.makeAuthenticatedRequest(endpoint, {}, 15000);

      if (!response.ok) {
        logger.warn(`Applications API returned ${response.status}`);
        return [];
      }

      const data = await response.json();
      logger.log(`[API] ✓ Loaded ${data?.length || 0} applications`);
      return data || [];
    } catch (error) {
      logger.error('[API] Failed to fetch applications:', error);
      return [];
    }
  }

  // ============================================================================
  // LOCATION ANALYTICS
  // ============================================================================

  // =================================================================
  // PACKET CAPTURE METHODS
  // =================================================================

  /**
   * Start packet capture on an access point
   * Endpoint: POST /platformmanager/v1/startappacketcapture
   */
  async startPacketCapture(config: {
    captureType: 'DATA_PORT' | 'WIRED' | 'WIRELESS';
    duration: number;
    truncation?: number;
    apSerialNumber?: string;
    radio?: string;
    direction?: 'INGRESS' | 'EGRESS';
    protocol?: 'TCP' | 'UDP' | 'ICMP';
    macAddress?: string;
    ipAddress?: string;
    includeWiredClients?: boolean;
    destination: 'FILE' | 'SCP';
    scpConfig?: {
      serverIp: string;
      username: string;
      password: string;
      path?: string;
    };
  }): Promise<{ id: string; message?: string }> {
    try {
      logger.log('[API] Starting packet capture:', config);
      const response = await this.makeAuthenticatedRequest(
        '/platformmanager/v1/startappacketcapture',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(config),
        },
        30000
      );

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        logger.error('[API] Packet capture start failed:', errorData);
        throw new Error(
          errorData.message || errorData.error || `Failed to start capture: ${response.status}`
        );
      }

      const data = await response.json();
      logger.log('[API] ✓ Packet capture started:', data);
      return data;
    } catch (error) {
      logger.error('[API] Failed to start packet capture:', error);
      throw error;
    }
  }

  /**
   * Stop packet capture
   * Endpoint: PUT /platformmanager/v1/stopappacketcapture
   */
  async stopPacketCapture(captureId?: string, stopAll?: boolean): Promise<void> {
    try {
      logger.log('[API] Stopping packet capture:', { captureId, stopAll });
      const body = stopAll ? { stopAll: true } : { captureId };

      const response = await this.makeAuthenticatedRequest(
        '/platformmanager/v1/stopappacketcapture',
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
        15000
      );

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        logger.error('[API] Packet capture stop failed:', errorData);
        throw new Error(
          errorData.message || errorData.error || `Failed to stop capture: ${response.status}`
        );
      }

      logger.log('[API] ✓ Packet capture stopped');
    } catch (error) {
      logger.error('[API] Failed to stop packet capture:', error);
      throw error;
    }
  }

  /**
   * Get active packet captures
   * Endpoint: GET /v1/packetcapture/active
   */
  async getActivePacketCaptures(): Promise<any[]> {
    try {
      logger.log('[API] Fetching active packet captures');

      // Try multiple possible endpoints
      const endpoints = [
        '/v1/packetcapture/active',
        '/v1/pcap/active',
        '/v1/capture/active',
        '/platformmanager/v1/packetcapture/active',
      ];

      for (const endpoint of endpoints) {
        try {
          const response = await this.makeAuthenticatedRequest(endpoint, {}, 10000);
          if (response.ok) {
            const data = await response.json();
            const captures = Array.isArray(data) ? data : data.captures || data.sessions || [];
            logger.log(`[API] ✓ Loaded ${captures.length} active captures`);
            return captures;
          }
        } catch (err) {
          continue;
        }
      }

      logger.warn('[API] No active captures endpoint available');
      return [];
    } catch (error) {
      logger.error('[API] Failed to fetch active captures:', error);
      return [];
    }
  }

  /**
   * Get packet capture files
   * Endpoint: GET /v1/packetcapture/files
   */
  async getPacketCaptureFiles(): Promise<any[]> {
    try {
      logger.log('[API] Fetching packet capture files');

      // Try multiple possible endpoints
      const endpoints = [
        '/v1/packetcapture/files',
        '/v1/pcap/files',
        '/v1/capture/files',
        '/platformmanager/v1/packetcapture/files',
      ];

      for (const endpoint of endpoints) {
        try {
          const response = await this.makeAuthenticatedRequest(endpoint, {}, 10000);
          if (response.ok) {
            const data = await response.json();
            const files = Array.isArray(data) ? data : data.files || data.captures || [];
            logger.log(`[API] ✓ Loaded ${files.length} capture files`);
            return files;
          }
        } catch (err) {
          continue;
        }
      }

      logger.warn('[API] No capture files endpoint available');
      return [];
    } catch (error) {
      logger.error('[API] Failed to fetch capture files:', error);
      return [];
    }
  }

  /**
   * Download packet capture file
   * Endpoint: GET /v1/packetcapture/download/{id}
   */
  async downloadPacketCaptureFile(fileId: string, filename: string): Promise<Blob> {
    try {
      logger.log('[API] Downloading packet capture file:', fileId);

      // Try multiple possible endpoints
      const endpoints = [
        `/v1/packetcapture/download/${fileId}`,
        `/v1/pcap/download/${fileId}`,
        `/v1/capture/download/${filename}`,
        `/platformmanager/v1/packetcapture/download/${fileId}`,
      ];

      for (const endpoint of endpoints) {
        try {
          const response = await this.makeAuthenticatedRequest(endpoint, {}, 60000);
          if (response.ok) {
            const blob = await response.blob();
            logger.log('[API] ✓ Downloaded capture file');
            return blob;
          }
        } catch (err) {
          continue;
        }
      }

      throw new Error('Download endpoint not available');
    } catch (error) {
      logger.error('[API] Failed to download capture file:', error);
      throw error;
    }
  }

  /**
   * Delete packet capture file
   * Endpoint: DELETE /v1/packetcapture/delete/{id}
   */
  async deletePacketCaptureFile(fileId: string, filename?: string): Promise<void> {
    try {
      logger.log('[API] Deleting packet capture file:', fileId);

      // Try multiple possible endpoints
      const endpoints = [
        `/v1/packetcapture/delete/${fileId}`,
        `/v1/pcap/delete/${fileId}`,
        `/v1/capture/delete/${filename || fileId}`,
        `/platformmanager/v1/packetcapture/delete/${fileId}`,
      ];

      for (const endpoint of endpoints) {
        try {
          const response = await this.makeAuthenticatedRequest(
            endpoint,
            { method: 'DELETE' },
            10000
          );
          if (response.ok) {
            logger.log('[API] ✓ Deleted capture file');
            return;
          }
        } catch (err) {
          continue;
        }
      }

      throw new Error('Delete endpoint not available');
    } catch (error) {
      logger.error('[API] Failed to delete capture file:', error);
      throw error;
    }
  }

  /**
   * Get AFC plans
   * Endpoint: GET /v1/afc/plans
   */
  async getAFCPlans(): Promise<any[]> {
    try {
      logger.log('[API] Fetching AFC plans');
      const response = await this.makeAuthenticatedRequest('/v1/afc/plans', {}, 10000);

      if (!response.ok) {
        logger.warn(`AFC plans API returned ${response.status}`);
        return [];
      }

      const data = await response.json();
      logger.log(`[API] ✓ Loaded ${data?.length || 0} AFC plans`);
      return data || [];
    } catch (error) {
      logger.error('[API] Failed to fetch AFC plans:', error);
      return [];
    }
  }

  /**
   * Create AFC plan
   * Endpoint: POST /v1/afc/plans
   */
  async createAFCPlan(planData: any): Promise<any> {
    try {
      logger.log('[API] Creating AFC plan:', planData.name);
      const response = await this.makeAuthenticatedRequest(
        '/v1/afc/plans',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(planData),
        },
        10000
      );

      if (!response.ok) {
        throw new Error(`Failed to create AFC plan: ${response.status}`);
      }

      const data = await response.json();
      logger.log('[API] ✓ AFC plan created:', data.id);
      return data;
    } catch (error) {
      logger.error('[API] Failed to create AFC plan:', error);
      throw error;
    }
  }

  /**
   * Run AFC analysis
   * Endpoint: POST /v1/afc/plans/{id}/analyze
   */
  async runAFCAnalysis(planId: string): Promise<any> {
    try {
      logger.log('[API] Running AFC analysis for plan:', planId);
      const endpoint = `/v1/afc/plans/${encodeURIComponent(planId)}/analyze`;
      const response = await this.makeAuthenticatedRequest(
        endpoint,
        {
          method: 'POST',
        },
        30000
      );

      if (!response.ok) {
        throw new Error(`Failed to run AFC analysis: ${response.status}`);
      }

      const data = await response.json();
      logger.log('[API] ✓ AFC analysis completed');
      return data;
    } catch (error) {
      logger.error('[API] Failed to run AFC analysis:', error);
      throw error;
    }
  }

  async getTopologyNameToIdMap(): Promise<Record<string, string>> {
    try {
      const response = await this.makeAuthenticatedRequest('/v1/topologies/nametoidmap', {}, 8000);
      if (!response.ok) return {};
      return await response.json();
    } catch (error) {
      logger.error('Error fetching topology name map:', error);
      return {};
    }
  }

  async getAaaPolicyNameToIdMap(): Promise<Record<string, string>> {
    try {
      const response = await this.makeAuthenticatedRequest('/v1/aaapolicy/nametoidmap', {}, 8000);
      if (!response.ok) return {};
      return await response.json();
    } catch (error) {
      logger.error('Error fetching AAA policy name map:', error);
      return {};
    }
  }

  async getCoSNameToIdMap(): Promise<Record<string, string>> {
    try {
      const response = await this.makeAuthenticatedRequest('/v1/cos/nametoidmap', {}, 8000);
      if (!response.ok) return {};
      return await response.json();
    } catch (error) {
      logger.error('Error fetching CoS name map:', error);
      return {};
    }
  }

  async getEGuestNameToIdMap(): Promise<Record<string, string>> {
    try {
      const response = await this.makeAuthenticatedRequest('/v1/eguest/nametoidmap', {}, 8000);
      if (!response.ok) return {};
      return await response.json();
    } catch (error) {
      logger.error('Error fetching eGuest name map:', error);
      return {};
    }
  }

  // ==================== WLAN/Service Info Endpoints ====================

  async getServiceSiteIds(serviceId: string): Promise<string[]> {
    try {
      const response = await this.makeAuthenticatedRequest(
        `/v1/services/${encodeURIComponent(serviceId)}/siteids`,
        {},
        8000
      );
      if (!response.ok) return [];
      return await response.json();
    } catch (error) {
      logger.error('Error fetching service site IDs:', error);
      return [];
    }
  }

  async getServiceDeviceIds(serviceId: string): Promise<string[]> {
    try {
      const response = await this.makeAuthenticatedRequest(
        `/v1/services/${encodeURIComponent(serviceId)}/deviceids`,
        {},
        8000
      );
      if (!response.ok) return [];
      return await response.json();
    } catch (error) {
      logger.error('Error fetching service device IDs:', error);
      return [];
    }
  }

  // ==================== AP Bulk Operations ====================

  async apBulkReboot(serialNumbers: string[]): Promise<unknown> {
    try {
      const response = await this.makeAuthenticatedRequest(
        '/v1/aps/reboot',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ serialNumbers }),
        },
        30000
      );
      if (!response.ok) throw new Error(`AP bulk reboot failed: ${response.status}`);
      return await response.json();
    } catch (error) {
      logger.error('Error rebooting APs:', error);
      throw error;
    }
  }

  async apFirmwareUpgrade(serialNumbers: string[], firmwareVersion?: string): Promise<unknown> {
    try {
      const response = await this.makeAuthenticatedRequest(
        '/v1/aps/swupgrade',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ serialNumbers, firmwareVersion }),
        },
        30000
      );
      if (!response.ok) throw new Error(`AP firmware upgrade failed: ${response.status}`);
      return await response.json();
    } catch (error) {
      logger.error('Error upgrading AP firmware:', error);
      throw error;
    }
  }

  async apReleaseToCloud(serialNumbers: string[]): Promise<unknown> {
    try {
      const response = await this.makeAuthenticatedRequest(
        '/v1/aps/releasetocloud',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ serialNumbers }),
        },
        30000
      );
      if (!response.ok) throw new Error(`AP release to cloud failed: ${response.status}`);
      return await response.json();
    } catch (error) {
      logger.error('Error releasing APs to cloud:', error);
      throw error;
    }
  }

  async apRegistration(
    serialNumbers: string[],
    action: 'register' | 'unregister'
  ): Promise<unknown> {
    try {
      const response = await this.makeAuthenticatedRequest(
        '/v1/aps/registration',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ serialNumbers, action }),
        },
        30000
      );
      if (!response.ok) throw new Error(`AP registration failed: ${response.status}`);
      return await response.json();
    } catch (error) {
      logger.error('Error with AP registration:', error);
      throw error;
    }
  }
}

export const apiService = new ApiService();
