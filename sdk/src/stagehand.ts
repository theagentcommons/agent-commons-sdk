// Stagehand wrapper for Agent Commons v2.
// Structural types only, so @theagentcommons/sdk never depends on @browserbasehq/stagehand.
// All lookup / Plan-B / reporting behavior lives in browser-hook.ts; this file only adapts the
// three Stagehand page shapes to it:
//   v4: stagehand.browser.context.activePage(), async page.url(), goto({ timeout })
//   v3: stagehand.context.activePage(), sync page.url(), goto({ timeoutMs })
//   v2: stagehand.page (a Playwright page), goto({ timeout })
import {
  attachAgentCommons,
  type BrowserHookOptions,
  classifyNavigationOutcome,
  type NavigateGoalResult,
  type PlaywrightPageLike,
  type PlaywrightResponseLike,
} from "./browser-hook.js";
import {
  AgentCommons,
  type BatchFindResult,
  type DiscoverOptions,
  type DiscoverResult,
  type FindOptions,
  type OutcomeKind,
  type SitePreflight,
} from "./index.js";

export interface StagehandPageLike {
  url(): string | Promise<string>;
  title(): Promise<string>;
  goto(
    url: string,
    options?: {
      waitUntil?: "load" | "domcontentloaded" | "networkidle";
      timeout?: number;
      timeoutMs?: number;
    },
  ): Promise<PlaywrightResponseLike | null>;
}

/** Any Stagehand v2, v3 or v4 instance. */
export interface StagehandLike {
  /** v4 */
  readonly browser?: unknown;
  /** v3 */
  readonly context?: unknown;
  /** v2 */
  readonly page?: StagehandPageLike;
}

// sniffDataEndpoints needs Playwright page events, which this wrapper does not forward. The
// Playwright hook's recoverOn404 (which wraps page.goto) is replaced by the option below.
export interface StagehandOptions
  extends Omit<BrowserHookOptions, "recoverOn404" | "sniffDataEndpoints"> {
  /**
   * Off by default. When `gotoGoal` opens the looked-up URL and the server answers HTTP 404 or
   * 410, open the first ready same-site entry of that lookup's `fallbacks` instead, once.
   * - The 404 is reported as usual first (or queued for the next lookup when `autoReport` is false).
   * - One attempt per `gotoGoal`: if the fallback also fails, that result is returned as is.
   * - Never used for `blocked` or `needs_login`, for soft 404s (a 200 page that says "not found"),
   *   or together with `retryOnFailure` (which already asks the service for a Plan B).
   * - The recovered page has no report token, so `reportLast()` returns false after a recovery.
   */
  recoverOn404?: boolean;
}

export interface StagehandGotoOptions {
  /** Opened when Agent Commons has no ready URL (default: a ready fallback, then the site home page). */
  fallbackUrl?: string;
  waitUntil?: "load" | "domcontentloaded" | "networkidle";
  /** Navigation timeout in milliseconds. */
  timeout?: number;
  storeGoal?: boolean;
}

export interface StagehandGoalResult extends NavigateGoalResult {
  /** Access lane for the page, e.g. "plain HTTP request works". Empty when the lookup failed. */
  wayIn: string;
  /** Known gotchas for the page. Empty when there are none. */
  notes: string;
  /** True when `recoverOn404` replaced a 404 page with one of the lookup's fallbacks. */
  recovered: boolean;
  /** The URL that returned 404, when `recovered` is true. */
  recoveredFrom?: string;
}

export interface AgentCommonsStagehand<S extends StagehandLike = StagehandLike> {
  readonly stagehand: S;
  readonly client: AgentCommons;
  /** Look up the best URL for (site, goal), open it on Stagehand's active page, and auto-report clear failures. */
  gotoGoal(site: string, goal: string, opts?: StagehandGotoOptions): Promise<StagehandGoalResult>;
  /** Report the most recent navigation once you know whether the page answered the goal. */
  reportLast(outcome: OutcomeKind, note?: string): Promise<boolean>;
  /** Site preflight (`GET /v1/site/<domain>`): lanes, published agent files, top pages. Null on any failure. */
  getSite(site: string): Promise<SitePreflight | null>;
  /** Find the official site(s) for a goal when you do not know the domain (`POST /v1/discover`). */
  discover(goal: string | DiscoverOptions): Promise<DiscoverResult>;
  /** Up to 10 lookups in one request (`POST /v1/find/batch`). Nothing is opened. */
  findBatch(queries: FindOptions[]): Promise<BatchFindResult>;
}

interface ActivePage {
  page: StagehandPageLike;
  timeoutKey: "timeout" | "timeoutMs";
}

async function activePageOf(context: unknown): Promise<StagehandPageLike | undefined> {
  const ctx = context as
    | { activePage?: () => StagehandPageLike | undefined | Promise<StagehandPageLike | undefined> }
    | null
    | undefined;
  return typeof ctx?.activePage === "function" ? await ctx.activePage() : undefined;
}

async function resolveActivePage(stagehand: StagehandLike): Promise<ActivePage> {
  const browser = stagehand.browser as { context?: unknown } | null | undefined;
  const v4Page = await activePageOf(browser?.context);
  if (v4Page) return { page: v4Page, timeoutKey: "timeout" };
  const v3Page = await activePageOf(stagehand.context);
  if (v3Page) return { page: v3Page, timeoutKey: "timeoutMs" };
  if (stagehand.page) return { page: stagehand.page, timeoutKey: "timeout" };
  throw new Error(
    "Agent Commons found no open Stagehand page. Initialize Stagehand and open a page first.",
  );
}

function hostOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

/** First fallback that is a filled-in http(s) URL on the lookup's own site and not the page that failed. */
function recoveryUrl(result: NavigateGoalResult): string | null {
  const find = result.find;
  if (!find) return null;
  const site = find.site.toLowerCase().replace(/^www\./, "");
  for (const fallback of find.fallbacks ?? []) {
    const url = fallback?.url;
    if (typeof url !== "string" || /[{}]/.test(url)) continue;
    if (url === find.url || url === result.finalUrl) continue;
    const host = hostOf(url);
    if (host && site && (host === site || host.endsWith(`.${site}`))) return url;
  }
  return null;
}

/**
 * Add Agent Commons lookups to a Stagehand instance (v2, v3 or v4):
 * - `commons.gotoGoal(site, goal)` resolves via `/v1/find`, then calls `page.goto` on the active page.
 * - `404` / `blocked` / `needs_login` are reported automatically; `retryOnFailure: true` also opens Plan B once.
 * - `ok` is sent along with the next `gotoGoal`, unless `reportLast()` says otherwise first.
 * - `getSite`, `discover` and `findBatch` call the same client without opening anything.
 * - `recoverOn404: true` (off by default) opens one of the lookup's own fallbacks after a real 404.
 *
 * The Stagehand instance itself is not modified. Goals are stored redacted by default (never
 * published); pass `storeGoal: false` to opt out.
 */
export function withAgentCommons<S extends StagehandLike>(
  stagehand: S,
  options: StagehandOptions = {},
): AgentCommonsStagehand<S> {
  let active: ActivePage | undefined;
  // PlaywrightPageLike.url() is sync but Stagehand v4's is async, so keep the last value read.
  let currentUrl = "";

  async function refreshUrl(page: StagehandPageLike): Promise<void> {
    try {
      currentUrl = await page.url();
    } catch {
      currentUrl = "";
    }
  }

  const adapter: PlaywrightPageLike = {
    url: () => currentUrl,
    title: async () => (active ? active.page.title() : ""),
    async goto(url, gotoOptions = {}) {
      if (!active) active = await resolveActivePage(stagehand);
      const { page, timeoutKey } = active;
      const { waitUntil, timeout } = gotoOptions;
      const response = await page.goto(url, {
        // Stagehand v3 and v4 have no "commit" state.
        waitUntil: waitUntil === "commit" ? "domcontentloaded" : waitUntil,
        ...(timeout === undefined ? {} : { [timeoutKey]: timeout }),
      });
      await refreshUrl(page);
      return response;
    },
  };

  const hook = attachAgentCommons(adapter, {
    ...options,
    recoverOn404: false,
    client:
      options.client instanceof AgentCommons
        ? options.client
        : { agent: "stagehand", ...options.client },
  });

  return {
    stagehand,
    client: hook.client,
    async gotoGoal(site, goal, opts) {
      // The active page can change between calls (popups, new tabs), so look it up every time.
      active = await resolveActivePage(stagehand);
      await refreshUrl(active.page);
      const result = await hook.gotoGoal(site, goal, opts);
      const base = {
        ...result,
        wayIn: result.find?.way_in ?? "",
        notes: result.find?.notes ?? "",
        recovered: false,
      };
      const status = result.response?.status();
      if (
        options.recoverOn404 !== true ||
        options.retryOnFailure === true ||
        result.outcome !== "404" ||
        (status !== 404 && status !== 410) ||
        // Same test the hook uses to decide it opened the looked-up URL (not a home fallback).
        result.find?.ready !== true ||
        !/^https?:\/\//i.test(result.find.url) ||
        /\{[^}]+\}/.test(result.find.url)
      ) {
        return base;
      }
      const target = recoveryUrl(result);
      if (!target) return base;
      // One attempt, straight to a fallback the lookup already returned: no second lookup.
      const response = await adapter.goto(target, {
        waitUntil: opts?.waitUntil ?? "domcontentloaded",
        timeout: opts?.timeout,
      });
      const finalUrl = response?.url() || currentUrl || target;
      const title = await active.page.title().catch(() => "");
      return {
        ...base,
        response,
        finalUrl,
        outcome: classifyNavigationOutcome({
          status: response ? response.status() : null,
          finalUrl,
          title,
          goal,
          requestedUrl: target,
        }),
        suspect: null,
        recovered: true,
        recoveredFrom: result.finalUrl,
      };
    },
    reportLast: (outcome, note) => hook.reportLast(outcome, note),
    getSite: (site) => hook.client.getSite(site),
    discover: (goal) => hook.client.discover(typeof goal === "string" ? { goal } : goal),
    findBatch: (queries) => hook.client.findBatch(queries),
  };
}
