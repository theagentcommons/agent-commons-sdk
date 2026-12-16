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
  site: string;
  goal: string;
  currentUrl?: string;
  agent?: string;
  rig?: "plain" | "headless" | "browser" | "extension" | string;
  storeGoal?: boolean;
  previous?: {
    report_token: string;
    outcome: OutcomeKind;
    final_url?: string;
  };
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

  async findPageUrl(opts: FindOptions): Promise<FindResult> {
    const res = await this.fetchImpl(`${this.baseUrl}/v1/find`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        site: opts.site,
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
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Agent Commons /v1/find failed (${res.status}): ${text}`);
    }
    return (await res.json()) as FindResult;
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
