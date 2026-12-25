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
  type NavigateGoalResult,
  type PlaywrightPageLike,
  type PlaywrightResponseLike,
} from "./browser-hook.js";
import { AgentCommons, type OutcomeKind } from "./index.js";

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

// sniffDataEndpoints needs Playwright page events, which this wrapper does not forward.
export type StagehandOptions = Omit<BrowserHookOptions, "recoverOn404" | "sniffDataEndpoints">;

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
}

export interface AgentCommonsStagehand<S extends StagehandLike = StagehandLike> {
  readonly stagehand: S;
  readonly client: AgentCommons;
  /** Look up the best URL for (site, goal), open it on Stagehand's active page, and auto-report clear failures. */
  gotoGoal(site: string, goal: string, opts?: StagehandGotoOptions): Promise<StagehandGoalResult>;
  /** Report the most recent navigation once you know whether the page answered the goal. */
  reportLast(outcome: OutcomeKind, note?: string): Promise<boolean>;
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

/**
 * Add Agent Commons lookups to a Stagehand instance (v2, v3 or v4):
 * - `commons.gotoGoal(site, goal)` resolves via `/v1/find`, then calls `page.goto` on the active page.
 * - `404` / `blocked` / `needs_login` are reported automatically; `retryOnFailure: true` also opens Plan B once.
 * - `ok` is sent along with the next `gotoGoal`, unless `reportLast()` says otherwise first.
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
      return { ...result, wayIn: result.find?.way_in ?? "", notes: result.find?.notes ?? "" };
    },
    reportLast: (outcome, note) => hook.reportLast(outcome, note),
  };
}
