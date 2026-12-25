// @theagentcommons/sdk — lightweight TypeScript client for Agent Commons v2.
// Fails open when desired, defaults to storeGoal: true (redacted; pass false to opt out),
// and supports automatic piggybacking of the previous run's outcome.

export type OutcomeKind = "ok" | "404" | "blocked" | "wrong_page" | "needs_login";

/** Strip query string and hash from a URL so tokens or PII are never sent in current_url. */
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

export interface FindOptions {
  /** Target website domain or URL (e.g. "amtrak.com"). Omit or pass "auto" to auto-discover the official site. */
  site?: string;
  goal: string;
  currentUrl?: string;
  agent?: string;
  rig?: "plain" | "headless" | "browser" | "extension" | string;
  storeGoal?: boolean;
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
      previous: opts.previous
        ? {
            ...opts.previous,
            final_url: sanitizeCurrentUrl(opts.previous.final_url),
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
          final_url: sanitizeCurrentUrl(input.finalUrl),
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
  type AgentCommonsBrowserHook,
  attachAgentCommons,
  type BrowserHookOptions,
  classifyNavigationOutcome,
  type NavigateGoalResult,
  type PlaywrightPageLike,
  type PlaywrightResponseLike,
} from "./browser-hook.js";
