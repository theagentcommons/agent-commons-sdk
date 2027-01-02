// @theagentcommons/sdk — lightweight TypeScript client for Agent Commons v2.
// Fails open when desired, defaults to storeGoal: true (redacted; pass false to opt out),
// and supports automatic piggybacking of the previous run's outcome.

export type OutcomeKind = "ok" | "404" | "blocked" | "wrong_page" | "needs_login";

/** Strip query string and hash from `current_url` so tokens or PII are never sent. */
export function sanitizeCurrentUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
    return `${u.origin}${u.pathname}`;
  } catch {
    return undefined;
  }
}

const REPORT_URL_MAX_LENGTH = 2048;
const REPORT_URL_MAX_PARAMS = 12;
const REPORT_URL_RE = /^(https?):\/\/([^/?#]*)([^?#]*)(?:\?([^#]*))?/i;
const REPORT_HOST_RE = /^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)(?::([0-9]{0,5}))?$/;
const REPORT_PARAM_NAME_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,30}(?:\[\])?$/;

/**
 * True when a query parameter name is short, plain ASCII and word-like. Emails, phone numbers,
 * IDs and tokens used as a name fail one of these checks and are dropped.
 */
function isSafeReportParamName(name: string): boolean {
  if (!REPORT_PARAM_NAME_RE.test(name)) return false;
  const bare = name.endsWith("[]") ? name.slice(0, -2) : name;
  if (bare.replace(/[^0-9]/g, "").length >= 4) return false;
  if (/^[A-Fa-f0-9]{16,}$/.test(bare.replace(/[_.-]/g, ""))) return false;
  const words = bare.replace(/([a-z0-9])([A-Z])/g, "$1_$2").split(/[_.-]/);
  if (words.some((word) => word.length > 16)) return false;
  const upper = bare.replace(/[^A-Z]/g, "").length;
  const lower = bare.replace(/[^a-z]/g, "").length;
  if (bare.length >= 12 && lower > 0 && upper * 3 > upper + lower) return false;
  return true;
}

/**
 * Clean a URL for an outcome report (`final_url`). Keeps scheme, host, port and path, and keeps
 * query parameter NAMES with every value replaced by `_` (`?month=_&sort=_`), so the service can
 * learn which parameters a page takes without ever receiving a value.
 *
 * - Values are never sent. Names are de-duplicated, sorted, and capped at 12.
 * - A name is kept only if it is short, ASCII and word-like (`month`, `sort_by`, `tags[]`);
 *   anything shaped like an email, number, ID or token is dropped.
 * - Credentials (`user:pass@`) and the `#fragment` are dropped. The path is sent as given.
 * - Returns `undefined` for anything that is not a plain http(s) URL with an ASCII host name.
 *
 * The Python SDK's `sanitize_report_url` returns the same string for the same input.
 */
export function sanitizeReportUrl(raw: string | undefined | null): string | undefined {
  if (typeof raw !== "string") return undefined;
  const text = raw.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "");
  if (!text || text.length > REPORT_URL_MAX_LENGTH) return undefined;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is being rejected.
  if (/[\u0000-\u0020\u007f\\]/.test(text)) return undefined;
  const parts = REPORT_URL_RE.exec(text);
  if (!parts) return undefined;
  const scheme = (parts[1] ?? "").toLowerCase();
  const authority = parts[2] ?? "";
  const hostMatch = REPORT_HOST_RE.exec(authority.slice(authority.lastIndexOf("@") + 1));
  if (!hostMatch) return undefined;
  let port = "";
  if (hostMatch[2]) {
    const portNumber = Number(hostMatch[2]);
    if (portNumber > 65535) return undefined;
    if (portNumber !== (scheme === "https" ? 443 : 80)) port = `:${portNumber}`;
  }

  const names = new Set<string>();
  for (const pair of (parts[4] ?? "").split("&")) {
    const eq = pair.indexOf("=");
    const rawName = eq === -1 ? pair : pair.slice(0, eq);
    if (!rawName) continue;
    let name: string;
    try {
      name = decodeURIComponent(rawName.replace(/\+/g, " "));
    } catch {
      continue;
    }
    if (isSafeReportParamName(name)) names.add(name);
  }
  const kept = [...names].sort().slice(0, REPORT_URL_MAX_PARAMS);
  const query = kept.length > 0 ? `?${kept.map((name) => `${name}=_`).join("&")}` : "";
  return `${scheme}://${(hostMatch[1] ?? "").toLowerCase()}${port}${parts[3] || "/"}${query}`;
}

/** How closely the returned URL matches the goal. Absent on servers that predate the field. */
export type MatchQuality = "exact" | "hub" | "search_fallback" | "home_fallback" | "unmapped";

export interface FindOptions {
  /** Target website domain or URL (e.g. "amtrak.com"). Omit or pass "auto" to auto-discover the official site. */
  site?: string;
  goal: string;
  currentUrl?: string;
  agent?: string;
  rig?: "plain" | "headless" | "browser" | "extension" | string;
  storeGoal?: boolean;
  /** Up to 5 prior report_tokens whose pages should be excluded (Plan B/C+ monotonic recovery). */
  excludeTokens?: string[];
  previous?: {
    report_token: string;
    outcome: OutcomeKind;
    final_url?: string;
    note?: string;
    data_endpoint?: string;
  };
}

export interface DataEndpoint {
  url: string;
  kind: "json" | "feed" | "openapi";
  description: string;
}

export interface DiscoverOptions {
  goal: string;
  limit?: number;
  agent?: string;
}

export interface DiscoverMatch {
  site: string;
  url: string;
  title: string;
  way_in: string;
  data_endpoints: DataEndpoint[];
  score: number;
}

export interface DiscoverResult {
  goal: string;
  matches: DiscoverMatch[];
  took_ms: number;
}

export type RigKind = "plain" | "headless" | "browser" | "extension";

export interface RigRate {
  observations: number;
  ok: number;
  blocked: number;
  ok_rate: number;
}

export interface SitePreflight {
  site: string;
  mapped: boolean;
  opted_out: boolean;
  way_in: string;
  access_lanes: Record<string, unknown>;
  agent_files: {
    llms_txt: boolean;
    mcp_url: string | null;
    openapi_url: string | null;
    data_endpoints: DataEndpoint[];
  };
  card_count: number;
  top_pages: Array<{ url: string; title: string }>;
  summary_md_url: string | null;
  rig_rates?: Partial<Record<RigKind, RigRate>>;
  took_ms: number;
}

export interface BatchFindItemResult {
  ok: boolean;
  result?: FindResult;
  status?: number;
  error?: string;
  retry_after_s?: number;
}

export interface BatchFindResult {
  results: BatchFindItemResult[];
  took_ms: number;
}

export interface FindAccess {
  lane: string;
  recommended_action: string;
  bot_manager: string | null;
  /** HTTP status code observed on the site's plain-HTTP homepage probe (e.g. 200, 403, 999), when recorded. */
  http_status?: number | null;
  /** How the access lane was observed: `"plain_http"`, `"robots_disallow"`, or `"fleet_browser_report"`. */
  probe_method?: string | null;
  requires_auth: boolean;
  observed_at: string | null;
  mcp_url: string | null;
  openapi_url: string | null;
  llms_txt: boolean;
  data_endpoints: DataEndpoint[];
}

export interface FindHealth {
  ok_count: number;
  fail_count: number;
  verified_at: string | null;
}

export interface FindShortcut {
  kind: "json" | "mcp" | "openapi" | "feed";
  url: string;
  ready: boolean;
  description: string;
}

export interface FindCardMeta {
  url_pattern: string;
  missing_slots: string[];
  params: Record<string, unknown>;
  filters: string[];
  fields: string[];
}

export interface FindResult {
  site: string;
  mapped: boolean;
  way_in: string;
  url: string;
  ready: boolean;
  notes: string;
  fallbacks: Array<{ url: string; title: string }>;
  report_token: string;
  report_url: string;
  cached: boolean;
  took_ms: number;
  /** `home_fallback` and `search_fallback` mean no page matching the goal was found. */
  match_quality?: MatchQuality;
  /** Structured access/lane/shortcut details alongside prose `way_in`. */
  access?: FindAccess;
  /** Observed reliability counters and last worker verification timestamp. */
  health?: FindHealth;
  /** Raw `{slot}` template URL when `url` walked up to a slot-free parent page. */
  template_url?: string | null;
  /** Highest-value verified browser-skip shortcut (filled JSON endpoint, MCP, OpenAPI, or feed). */
  shortcut?: FindShortcut | null;
  /** Compact UI filters, fields, params, and missing_slots on the matched card. */
  card_meta?: FindCardMeta | null;
}

/**
 * Status of the API key in use (`GET /v1/me`). For the limit and usage fields, `null` means
 * "no limit"; fields marked optional are absent on servers that predate them.
 */
export interface MeResult {
  key_prefix: string;
  /** `"free"`, a paid plan name, or `"internal"`. */
  plan: string;
  tier: "free" | "contributor" | "internal" | (string & {});
  cold_limit_per_min: number | null;
  daily_cold_quota: number | null;
  monthly_cold_quota?: number | null;
  cold_used_today: number | null;
  cold_used_this_month?: number | null;
  /** True when reporting outcomes has earned this key a higher limit. */
  contributor_boost: boolean;
  lookups_30d: number;
  reports_30d: number;
  report_rate: number;
  pricing_url?: string | null;
  billing_portal_url?: string | null;
}

export interface ReportResult {
  accepted: boolean;
  duplicate?: boolean;
  held?: boolean;
  reason?: string;
}

export interface ClientOptions {
  baseUrl?: string;
  apiKey?: string;
  agent?: string;
  rig?: string;
  storeGoal?: boolean;
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
}

export class AgentCommonsError extends Error {
  readonly status?: number;
  readonly code: string;
  readonly reason: string;
  readonly retryable: boolean;
  readonly retryAfter?: number;
  readonly endpoint: string;

  constructor(opts: {
    message: string;
    endpoint: string;
    status?: number;
    code: string;
    reason: string;
    retryable: boolean;
    retryAfter?: number;
  }) {
    super(opts.message);
    this.name = "AgentCommonsError";
    this.endpoint = opts.endpoint;
    this.status = opts.status;
    this.code = opts.code;
    this.reason = opts.reason;
    this.retryable = opts.retryable;
    this.retryAfter = opts.retryAfter;
  }
}

function buildHttpError(endpoint: string, res: Response, bodyText: string): AgentCommonsError {
  let reason = bodyText.trim() || `HTTP ${res.status}`;
  try {
    const parsed = JSON.parse(bodyText) as { error?: unknown; message?: unknown };
    if (typeof parsed.error === "string" && parsed.error.trim()) {
      reason = parsed.error.trim();
    } else if (typeof parsed.message === "string" && parsed.message.trim()) {
      reason = parsed.message.trim();
    }
  } catch {
    // non-JSON response body
  }
  const rawRetryAfter = res.headers.get("retry-after");
  const parsedRetryAfter = rawRetryAfter ? Number.parseInt(rawRetryAfter, 10) : Number.NaN;
  const retryAfter = Number.isFinite(parsedRetryAfter) ? parsedRetryAfter : undefined;
  const code =
    res.status === 429
      ? "rate_limited"
      : res.status === 400
        ? "invalid_input"
        : res.status === 404
          ? "not_found"
          : res.status >= 500
            ? "server_error"
            : "http_error";
  return new AgentCommonsError({
    message: `Agent Commons ${endpoint} failed (${res.status}): ${bodyText}`,
    endpoint,
    status: res.status,
    code,
    reason,
    retryable: res.status === 429 || res.status >= 500,
    retryAfter,
  });
}

export class AgentCommons {
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly defaultAgent?: string;
  private readonly defaultRig?: string;
  private readonly defaultStoreGoal: boolean;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(opts: ClientOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? "https://agent-commons.org").replace(/\/+$/, "");
    this.apiKey = opts.apiKey;
    this.defaultAgent = opts.agent;
    this.defaultRig = opts.rig;
    this.defaultStoreGoal = opts.storeGoal ?? true;
    this.timeoutMs = opts.timeoutMs ?? 5000;
    this.fetchImpl = opts.fetch ?? globalThis.fetch;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { "content-type": "application/json" };
    if (this.apiKey) h.authorization = `Bearer ${this.apiKey}`;
    return h;
  }

  private buildFindPayload(opts: FindOptions): Record<string, unknown> {
    const payload: Record<string, unknown> = {
      goal: opts.goal,
      current_url: sanitizeCurrentUrl(opts.currentUrl),
      agent: opts.agent ?? this.defaultAgent,
      rig: opts.rig ?? this.defaultRig,
      store_goal: opts.storeGoal ?? this.defaultStoreGoal,
      exclude_tokens: opts.excludeTokens?.slice(0, 5),
      previous: opts.previous
        ? {
            ...opts.previous,
            final_url: sanitizeReportUrl(opts.previous.final_url),
          }
        : undefined,
    };
    const trimmedSite = opts.site?.trim();
    if (trimmedSite) payload.site = trimmedSite;
    return payload;
  }

  async findPageUrl(opts: FindOptions): Promise<FindResult> {
    const res = await this.fetchImpl(`${this.baseUrl}/v1/find`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(this.buildFindPayload(opts)),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw buildHttpError("/v1/find", res, text);
    }
    return (await res.json()) as FindResult;
  }

  /** Run up to 10 route lookups in a single HTTP round-trip (`POST /v1/find/batch`). */
  async findBatch(queries: FindOptions[]): Promise<BatchFindResult> {
    const res = await this.fetchImpl(`${this.baseUrl}/v1/find/batch`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ queries: queries.map((q) => this.buildFindPayload(q)) }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw buildHttpError("/v1/find/batch", res, text);
    }
    return (await res.json()) as BatchFindResult;
  }

  /** Discover the best official destination site(s) for a goal across indexed domains (`POST /v1/discover`). */
  async discover(opts: DiscoverOptions): Promise<DiscoverResult> {
    const res = await this.fetchImpl(`${this.baseUrl}/v1/discover`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        goal: opts.goal,
        limit: opts.limit,
        agent: opts.agent ?? this.defaultAgent,
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw buildHttpError("/v1/discover", res, text);
    }
    return (await res.json()) as DiscoverResult;
  }

  /** Fail-open variant: returns null on network error/timeout so browsing never crashes. */
  async tryFindPageUrl(opts: FindOptions): Promise<FindResult | null> {
    try {
      return await this.findPageUrl(opts);
    } catch {
      return null;
    }
  }

  async reportOutcome(input: {
    reportToken: string;
    outcome: OutcomeKind;
    rig?: string;
    finalUrl?: string;
    note?: string;
    dataEndpoint?: string;
  }): Promise<ReportResult> {
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/v1/report`, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({
          report_token: input.reportToken,
          outcome: input.outcome,
          rig: input.rig ?? this.defaultRig,
          final_url: sanitizeReportUrl(input.finalUrl),
          note: input.note?.trim() || undefined,
          data_endpoint: input.dataEndpoint?.trim() || undefined,
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      return (await res
        .json()
        .catch(() => ({ accepted: false, reason: `HTTP ${res.status}` }))) as ReportResult;
    } catch (err) {
      return {
        accepted: false,
        reason: err instanceof Error ? err.message : "network error",
      };
    }
  }

  /**
   * Plan, limits and usage for this client's API key (`GET /v1/me`). Needs `apiKey`; throws
   * `AgentCommonsError` on any HTTP error (401 without a valid key).
   */
  async getMe(): Promise<MeResult> {
    const res = await this.fetchImpl(`${this.baseUrl}/v1/me`, {
      headers: this.headers(),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw buildHttpError("/v1/me", res, text);
    }
    return (await res.json()) as MeResult;
  }

  /** Fetch fast JSON preflight metadata (`GET /v1/site/<domain>`) for a site; fails open to null. */
  async getSite(site: string): Promise<SitePreflight | null> {
    const clean = site
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, "")
      .split("/")[0]
      ?.replace(/^www\./, "");
    if (!clean) return null;
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/v1/site/${encodeURIComponent(clean)}`, {
        headers: this.headers(),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      return res.ok ? ((await res.json()) as SitePreflight) : null;
    } catch {
      return null;
    }
  }

  /** Fetch the markdown overview page (`/p/<domain>.md`) for a site; fails open to null. */
  async getSiteSummary(site: string): Promise<string | null> {
    const clean = site
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, "")
      .split("/")[0]
      ?.replace(/^www\./, "");
    if (!clean) return null;
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/p/${encodeURIComponent(clean)}.md`, {
        headers: { accept: "text/markdown" },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      return res.ok ? await res.text() : null;
    } catch {
      return null;
    }
  }
}

export {
  BEACON_MAX_BATCH,
  type BeaconBotManager,
  type BeaconNavigation,
  type BeaconOptions,
  BeaconReporter,
  type BeaconRig,
  type BeaconSignal,
  type BeaconStatusClass,
  beaconBotManager,
  beaconLocation,
  beaconPathPattern,
  beaconRig,
  beaconSignal,
  beaconStatusClass,
} from "./beacon.js";
export {
  type AgentCommonsBrowserHook,
  attachAgentCommons,
  type BrowserHookOptions,
  classifyNavigationOutcome,
  type NavigateGoalResult,
  type NavigationSuspect,
  navigationSuspect,
  type PlaywrightPageLike,
  type PlaywrightResponseLike,
} from "./browser-hook.js";
export {
  type BrowseFn,
  type BrowseRequest,
  type ExecuteOptions,
  type PlanRouteOptions,
  planRoute,
  ROUTER_USER_AGENT,
  type RouteExecution,
  type RouteExecutionStatus,
  type RoutePlan,
  type RoutePlanKind,
  type RouteRule,
  routeFor,
  type SmartRoute,
  type SmartRouteOptions,
  smartFetchOrBrowse,
} from "./smart-router.js";
