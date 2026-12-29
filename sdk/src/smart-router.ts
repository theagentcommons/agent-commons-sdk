// Smart multi-lane router for Agent Commons v2.
// Turns a /v1/find answer into one execution plan (fetch, site MCP, browser, or a human), and can
// run the plain-HTTP plans without booting a browser.
//
// No evasion, by construction:
// - bot_blocked / needs_login / geo_locked pages are never fetched or opened. They go to an
//   interface the site itself publishes (MCP server, public JSON endpoint) or to a human.
// - execute() sends one honest User-Agent, no cookies, no credentials, no browser look-alike
//   headers. A 401/403/429 or a challenge page ends the run; it is never retried, and a browser is
//   never used to get around it.
//
// The decision table lives in planRoute() and is mirrored line for line by
// python/src/agent_commons/smart_router.py; both are tested against
// sdk/test/fixtures/smart-router-cases.json.
import {
  AgentCommons,
  type ClientOptions,
  type FindOptions,
  type FindResult,
  type OutcomeKind,
} from "./index.js";

export type RoutePlanKind =
  | "fetch_json"
  | "fetch_html"
  | "call_mcp"
  | "open_headless"
  | "open_browser"
  | "hand_to_human";

/** Which row of the decision table produced the plan. */
export type RouteRule =
  | "gated_mcp"
  | "gated_json"
  | "gated_human"
  | "no_url_mcp"
  | "no_url_json"
  | "no_url_human"
  | "weak_browser"
  | "weak_headless"
  | "plain_json"
  | "plain_html"
  | "lane_headless"
  | "lane_browser"
  | "unknown_json"
  | "unknown_html";

export interface RoutePlan {
  plan: RoutePlanKind;
  /** What to act on: the page, the site's JSON endpoint, or its MCP server. Null for hand_to_human. */
  url: string | null;
  /** Only for an unverified ("unknown") lane: where execute() may go if the plain request fails without being refused. */
  fallback: "open_headless" | null;
  rule: RouteRule;
  /** True when the plan targets a page that matched the goal (`exact` or `hub`). */
  confident: boolean;
  lane: string;
  matchQuality: string | null;
  reason: string;
  /** What the site publishes for agents, whichever plan was chosen. */
  alternatives: { mcpUrl: string | null; jsonEndpoints: string[]; openapiUrl: string | null };
}

export interface PlanRouteOptions {
  /** Set false when your agent cannot speak MCP; `call_mcp` is then never chosen. Default true. */
  canCallMcp?: boolean;
}

const GATED_LANES = new Set(["bot_blocked", "needs_login", "geo_locked"]);
const WEAK_MATCHES = new Set(["home_fallback", "search_fallback", "unmapped"]);
const HTTP_URL_RE = /^(https?):\/\/([^/?#]*)([^?#]*)(\?[^#]*)?/i;
const HOST_RE = /^([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)\.?(?::[0-9]{1,5})?$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is being rejected.
const BAD_URL_CHARS_RE = /[\u0000-\u0020\u007f\\]/;
const SLOT_RE = /[{}]|%7b|%7d/i;

interface ParsedUrl {
  scheme: "http" | "https";
  host: string;
  path: string;
}

/** Parse a plain http(s) URL without credentials. Anything else is null. */
function parseHttpUrl(raw: unknown): ParsedUrl | null {
  if (typeof raw !== "string" || !raw || raw.length > 2048 || BAD_URL_CHARS_RE.test(raw)) {
    return null;
  }
  const m = HTTP_URL_RE.exec(raw);
  if (!m) return null;
  const authority = (m[2] ?? "").toLowerCase();
  if (authority.includes("@")) return null;
  const host = HOST_RE.exec(authority);
  if (!host?.[1]) return null;
  return {
    scheme: (m[1] ?? "").toLowerCase() as "http" | "https",
    host: host[1],
    path: m[3] ?? "",
  };
}

function siteDomain(site: unknown): string {
  if (typeof site !== "string") return "";
  const bare = site
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "");
  return (bare.split(/[/?#:]/)[0] ?? "").replace(/^www\./, "").replace(/\.+$/, "");
}

function hostOnSite(host: string, site: string): boolean {
  return Boolean(site) && (host === site || host.endsWith(`.${site}`));
}

/** A URL that may be requested: plain http(s), on the result's own site, no unfilled `{slot}`. */
function usableSiteUrl(raw: unknown, site: string): string | null {
  const parsed = parseHttpUrl(raw);
  if (!parsed || SLOT_RE.test(raw as string) || !hostOnSite(parsed.host, site)) return null;
  return raw as string;
}

function stripFragment(url: string): string {
  const i = url.indexOf("#");
  return i === -1 ? url : url.slice(0, i);
}

/**
 * The decision table (first matching row wins). Pure: no network, no clock.
 *
 * | # | When                                                              | Plan            | Target         |
 * |---|-------------------------------------------------------------------|-----------------|----------------|
 * | 1 | lane bot_blocked / needs_login / geo_locked, site has an MCP URL   | `call_mcp`      | MCP URL        |
 * | 2 | same lanes, site has a same-site public JSON endpoint              | `fetch_json`    | that endpoint  |
 * | 3 | same lanes, nothing published                                      | `hand_to_human` | none           |
 * | 4 | page URL unusable (not ready, unfilled `{slot}`, off-site, not http(s)), MCP URL | `call_mcp` | MCP URL  |
 * | 5 | page URL unusable, JSON endpoint                                   | `fetch_json`    | that endpoint  |
 * | 6 | page URL unusable, nothing published                               | `hand_to_human` | none           |
 * | 7 | weak match (home_fallback / search_fallback / unmapped), lane browser | `open_browser` | page URL     |
 * | 8 | weak match, any other lane                                         | `open_headless` | page URL       |
 * | 9 | lane plain_request, page URL is JSON                               | `fetch_json`    | page URL       |
 * | 10| lane plain_request                                                 | `fetch_html`    | page URL       |
 * | 11| lane headless                                                      | `open_headless` | page URL       |
 * | 12| lane browser                                                       | `open_browser`  | page URL       |
 * | 13| lane unknown (or missing), page URL is JSON                        | `fetch_json`, fallback `open_headless` | page URL |
 * | 14| lane unknown (or missing)                                          | `fetch_html`, fallback `open_headless` | page URL |
 *
 * `requires_auth: true` counts as lane needs_login. "Page URL is JSON" means its path ends in
 * `.json` or it is one of the site's published JSON endpoints. A weak match is never fetched
 * directly: the page is a home or search page that does not answer the goal, so the caller has to
 * navigate from it. Rows 1-6 are site-level interfaces and therefore never `confident`.
 */
export function planRoute(find: FindResult, options: PlanRouteOptions = {}): RoutePlan {
  const access = find.access && typeof find.access === "object" ? find.access : undefined;
  const site = siteDomain(find.site);
  const rawLane = typeof access?.lane === "string" ? access.lane.trim().toLowerCase() : "unknown";
  const lane = access?.requires_auth === true ? "needs_login" : rawLane || "unknown";
  const matchQuality = typeof find.match_quality === "string" ? find.match_quality : null;

  const mcpCandidate = access?.mcp_url;
  const mcpUrl =
    parseHttpUrl(mcpCandidate) && !SLOT_RE.test(mcpCandidate as string)
      ? (mcpCandidate as string)
      : null;
  const endpoints = Array.isArray(access?.data_endpoints) ? access.data_endpoints : [];
  const jsonEndpoints: string[] = [];
  for (const ep of endpoints) {
    if (!ep || typeof ep !== "object" || ep.kind !== "json") continue;
    const url = usableSiteUrl(ep.url, site);
    if (url && !jsonEndpoints.includes(url)) jsonEndpoints.push(url);
  }
  const openapiCandidate = access?.openapi_url;
  const alternatives = {
    mcpUrl,
    jsonEndpoints,
    openapiUrl: parseHttpUrl(openapiCandidate) ? (openapiCandidate as string) : null,
  };
  const useMcp = options.canCallMcp !== false && mcpUrl !== null;
  const jsonEndpoint = jsonEndpoints[0] ?? null;

  const make = (
    rule: RouteRule,
    plan: RoutePlanKind,
    url: string | null,
    reason: string,
    extra: { fallback?: "open_headless"; confident?: boolean } = {},
  ): RoutePlan => ({
    plan,
    url,
    fallback: extra.fallback ?? null,
    rule,
    confident: extra.confident ?? false,
    lane,
    matchQuality,
    reason,
    alternatives,
  });

  /** Rows 1-3 and 4-6: only what the site itself publishes, else a human. */
  const publishedOrHuman = (prefix: "gated" | "no_url", why: string): RoutePlan => {
    if (useMcp) {
      return make(`${prefix}_mcp`, "call_mcp", mcpUrl, `${why}; the site publishes an MCP server.`);
    }
    if (jsonEndpoint) {
      return make(
        `${prefix}_json`,
        "fetch_json",
        jsonEndpoint,
        `${why}; the site publishes a public JSON endpoint.`,
      );
    }
    return make(
      `${prefix}_human`,
      "hand_to_human",
      null,
      `${why}; the site publishes nothing for agents, so hand this to the user.`,
    );
  };

  if (GATED_LANES.has(lane)) {
    return publishedOrHuman("gated", `Lane is ${lane}, so the page is not requested`);
  }

  const pageUrl = find.ready === true ? usableSiteUrl(find.url, site) : null;
  if (!pageUrl) {
    return publishedOrHuman(
      "no_url",
      "No ready same-site URL (not ready, unfilled {slot}, or off-site)",
    );
  }

  if (find.mapped === false || (matchQuality !== null && WEAK_MATCHES.has(matchQuality))) {
    const why = `No page matched the goal (${matchQuality ?? "unmapped"}); navigate from this page instead of fetching it.`;
    return lane === "browser"
      ? make("weak_browser", "open_browser", pageUrl, why)
      : make("weak_headless", "open_headless", pageUrl, why);
  }

  const pagePath = parseHttpUrl(pageUrl)?.path.toLowerCase() ?? "";
  const isJson = pagePath.endsWith(".json") || jsonEndpoints.includes(stripFragment(pageUrl));
  if (lane === "plain_request") {
    return isJson
      ? make("plain_json", "fetch_json", pageUrl, "Plain HTTP works and the URL returns JSON.", {
          confident: true,
        })
      : make("plain_html", "fetch_html", pageUrl, "Plain HTTP works for this page.", {
          confident: true,
        });
  }
  if (lane === "headless") {
    return make("lane_headless", "open_headless", pageUrl, "This page needs a headless browser.", {
      confident: true,
    });
  }
  if (lane === "browser") {
    return make("lane_browser", "open_browser", pageUrl, "This page needs a real browser.", {
      confident: true,
    });
  }
  const why =
    "Lane is not verified yet: try one plain request, then a headless browser if it fails without being refused.";
  return isJson
    ? make("unknown_json", "fetch_json", pageUrl, why, {
        fallback: "open_headless",
        confident: true,
      })
    : make("unknown_html", "fetch_html", pageUrl, why, {
        fallback: "open_headless",
        confident: true,
      });
}

// ---------------------------------------------------------------------------------------------
// execute()

/** Sent on every direct request unless you pass your own honest `userAgent`. */
export const ROUTER_USER_AGENT = "agent-commons-sdk-js/0.3 (+https://agent-commons.org)";
const ACCEPT_JSON = "application/json";
const ACCEPT_HTML = "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1";
const BROWSER_UA_RE = /mozilla\/|applewebkit|chrome\/|safari\/|firefox\/|gecko\/|edg\/|opr\//i;
const CHALLENGE_TITLE_RE =
  /just a moment|attention required|access denied|verify you are human|are you a robot|pardon our interruption|bot verification/i;
const TITLE_RE = /<title[^>]*>([^<]{0,300})/i;

export interface BrowseRequest {
  url: string;
  mode: "headless" | "browser";
  plan: RoutePlan;
  find: FindResult;
}

/** Your browser. Only called for `open_headless` / `open_browser`; never after a refusal. */
export type BrowseFn = (request: BrowseRequest) => unknown;

export interface ExecuteOptions {
  browseFn?: BrowseFn;
  /** Used for the target site only. It never receives the Agent Commons API key. */
  fetch?: typeof globalThis.fetch;
  /** Whole-request budget, redirects included (default 10000). */
  timeoutMs?: number;
  /** Response bytes kept; longer bodies are cut and marked `truncated` (default 2000000). */
  maxBytes?: number;
  /** Same-site redirects followed (default 3). */
  maxRedirects?: number;
  /** Replaces the default User-Agent. Must name your agent; browser look-alikes are rejected. */
  userAgent?: string;
  /** Report a 404 / blocked / needs_login on the page URL to Agent Commons (default true). */
  autoReport?: boolean;
}

export type RouteExecutionStatus =
  | "fetched"
  | "browsed"
  | "not_run"
  | "blocked"
  | "needs_login"
  | "not_found"
  | "failed";

export interface RouteExecution {
  status: RouteExecutionStatus;
  /** The step that produced this result (the fallback, when it was used). */
  plan: RoutePlanKind;
  url: string | null;
  finalUrl: string | null;
  httpStatus: number | null;
  contentType: string | null;
  /** Response text for `fetched`; null otherwise. */
  body: string | null;
  /** Parsed body for a `fetch_json` that returned JSON. */
  json?: unknown;
  truncated: boolean;
  /** Whatever `browseFn` returned. */
  browse?: unknown;
  reason: string;
  /** True when a 404 / blocked / needs_login was reported to Agent Commons. */
  reported: boolean;
}

export interface SmartRoute extends RoutePlan {
  find: FindResult;
  /**
   * Run the plan.
   * - `fetch_json` / `fetch_html`: one GET, no browser.
   * - `open_headless` / `open_browser`: calls your `browseFn`; without one, returns `not_run`.
   * - `call_mcp` / `hand_to_human`: returns `not_run`; act on `url` yourself.
   * Never throws for network or HTTP failures.
   */
  execute(options?: ExecuteOptions): Promise<RouteExecution>;
  /** Report whether the page answered the goal (`ok` / `wrong_page` / ...). */
  report(outcome: OutcomeKind, note?: string): Promise<boolean>;
}

export interface SmartRouteOptions extends PlanRouteOptions, ExecuteOptions {
  /** An answer you already have. When omitted, `goal` (and usually `site`) is looked up. */
  find?: FindResult;
  site?: string;
  goal?: string;
  /** Extra lookup options (`rig`, `storeGoal`, `agent`, ...). */
  findOptions?: Omit<FindOptions, "site" | "goal">;
  client?: AgentCommons | ClientOptions;
}

type FailureKind = "network" | "timeout" | "server_error" | "bad_content" | "refused";

interface FetchOutcome extends RouteExecution {
  failure?: FailureKind;
}

function blank(plan: RoutePlanKind, url: string | null): RouteExecution {
  return {
    status: "not_run",
    plan,
    url,
    finalUrl: null,
    httpStatus: null,
    contentType: null,
    body: null,
    truncated: false,
    reason: "",
    reported: false,
  };
}

async function readBounded(
  res: Response,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  const decoder = new TextDecoder("utf-8");
  const reader = res.body?.getReader?.();
  if (!reader) {
    const bytes = new Uint8Array(await res.arrayBuffer());
    return {
      text: decoder.decode(bytes.subarray(0, maxBytes)),
      truncated: bytes.byteLength > maxBytes,
    };
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    if (total + value.byteLength > maxBytes) {
      chunks.push(value.subarray(0, maxBytes - total));
      total = maxBytes;
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: decoder.decode(merged), truncated };
}

/** One GET with manual, same-site-only redirects. Never throws. */
async function directFetch(
  kind: "fetch_json" | "fetch_html",
  startUrl: string,
  site: string,
  opts: Required<Pick<ExecuteOptions, "timeoutMs" | "maxBytes" | "maxRedirects">> & {
    fetchImpl: typeof globalThis.fetch;
    userAgent: string;
  },
): Promise<FetchOutcome> {
  const out: FetchOutcome = blank(kind, startUrl);
  const fail = (failure: FailureKind, reason: string): FetchOutcome => ({
    ...out,
    status: "failed",
    failure,
    reason,
  });
  const signal = AbortSignal.timeout(opts.timeoutMs);
  const startScheme = parseHttpUrl(startUrl)?.scheme;
  let url = startUrl;
  let res: Response | undefined;
  try {
    for (let hop = 0; ; hop++) {
      const parsed = parseHttpUrl(url);
      if (!parsed || SLOT_RE.test(url) || !hostOnSite(parsed.host, site)) {
        return fail("refused", "Refused: the URL (or a redirect) leaves the site.");
      }
      if (startScheme === "https" && parsed.scheme !== "https") {
        return fail("refused", "Refused: redirect from https to http.");
      }
      res = await opts.fetchImpl(url, {
        method: "GET",
        headers: {
          "user-agent": opts.userAgent,
          accept: kind === "fetch_json" ? ACCEPT_JSON : ACCEPT_HTML,
        },
        redirect: "manual",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        signal,
      });
      out.httpStatus = res.status;
      out.finalUrl = url;
      if (res.status < 300 || res.status >= 400 || res.status === 304) break;
      const location = res.headers.get("location");
      await res.body?.cancel?.().catch(() => {});
      if (!location) return fail("bad_content", "Redirect without a Location header.");
      if (hop >= opts.maxRedirects) return fail("refused", "Refused: too many redirects.");
      try {
        url = new URL(location, url).toString();
      } catch {
        return fail("bad_content", "Redirect to an invalid URL.");
      }
    }
    out.contentType = res.headers.get("content-type");
    const status = res.status;
    const stop = async (
      st: "blocked" | "needs_login" | "not_found",
      reason: string,
    ): Promise<FetchOutcome> => {
      await res?.body?.cancel?.().catch(() => {});
      return { ...out, status: st, reason };
    };
    if (status === 401) return stop("needs_login", "The site answered 401; stopping.");
    if (status === 403 || status === 429) {
      return stop("blocked", `The site answered ${status}; stopping without a retry.`);
    }
    if (res.headers.get("cf-mitigated")) {
      return stop("blocked", "The site answered with a challenge; stopping.");
    }
    if (status === 404 || status === 410) return stop("not_found", `The site answered ${status}.`);
    if (status >= 500) {
      await res.body?.cancel?.().catch(() => {});
      return fail("server_error", `The site answered ${status}.`);
    }
    if (status < 200 || status >= 300) {
      await res.body?.cancel?.().catch(() => {});
      return fail("bad_content", `Unexpected HTTP ${status}.`);
    }
    const { text, truncated } = await readBounded(res, opts.maxBytes);
    out.truncated = truncated;
    const title = TITLE_RE.exec(text.slice(0, 4096))?.[1] ?? "";
    if (CHALLENGE_TITLE_RE.test(title)) {
      return { ...out, status: "blocked", reason: "The site answered with a challenge page." };
    }
    if (kind === "fetch_json") {
      try {
        if (truncated) throw new Error("truncated");
        out.json = JSON.parse(text);
      } catch {
        return fail(
          "bad_content",
          truncated ? "JSON response exceeded maxBytes." : "The response was not JSON.",
        );
      }
    }
    return { ...out, status: "fetched", body: text, reason: `HTTP ${status}.` };
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    return name === "TimeoutError" || name === "AbortError"
      ? fail("timeout", "The request timed out.")
      : fail("network", "The request failed before a response arrived.");
  }
}

const REPORTABLE: Partial<Record<RouteExecutionStatus, OutcomeKind>> = {
  blocked: "blocked",
  needs_login: "needs_login",
  not_found: "404",
};
const FALLBACK_FAILURES = new Set<FailureKind>([
  "network",
  "timeout",
  "server_error",
  "bad_content",
]);

/** Attach `execute()` and `report()` to a plan. */
export function routeFor(find: FindResult, options: SmartRouteOptions = {}): SmartRoute {
  const plan = planRoute(find, options);
  const site = siteDomain(find.site);
  let client: AgentCommons | undefined;
  const getClient = (): AgentCommons => {
    client ??=
      options.client instanceof AgentCommons
        ? options.client
        : new AgentCommons(options.client ?? {});
    return client;
  };
  let lastRig: string | undefined;
  let lastFinalUrl: string | undefined;

  async function browse(
    mode: "headless" | "browser",
    url: string,
    browseFn: BrowseFn | undefined,
  ): Promise<RouteExecution> {
    const kind: RoutePlanKind = mode === "headless" ? "open_headless" : "open_browser";
    const out = blank(kind, url);
    if (!browseFn) {
      return { ...out, reason: `This needs a ${mode} browser and no browseFn was given.` };
    }
    try {
      const result = await browseFn({ url, mode, plan, find });
      lastRig = mode;
      return {
        ...out,
        status: "browsed",
        browse: result,
        reason: `Opened with browseFn (${mode}).`,
      };
    } catch (err) {
      return {
        ...out,
        status: "failed",
        reason: `browseFn threw: ${err instanceof Error ? err.message : "unknown error"}`,
      };
    }
  }

  async function execute(callOptions: ExecuteOptions = {}): Promise<RouteExecution> {
    const o = { ...options, ...callOptions };
    const url = plan.url;
    if (plan.plan === "call_mcp") {
      return {
        ...blank("call_mcp", url),
        reason: "Connect to the site's MCP server at `url` with your own MCP client.",
      };
    }
    if (plan.plan === "hand_to_human" || !url) {
      return { ...blank("hand_to_human", null), reason: plan.reason };
    }
    if (plan.plan === "open_headless") return browse("headless", url, o.browseFn);
    if (plan.plan === "open_browser") return browse("browser", url, o.browseFn);

    const userAgent = (o.userAgent ?? ROUTER_USER_AGENT).trim();
    if (!userAgent || BROWSER_UA_RE.test(userAgent)) {
      throw new TypeError(
        "userAgent must name your agent honestly; browser User-Agent strings are not accepted.",
      );
    }
    const fetched = await directFetch(plan.plan, url, site, {
      fetchImpl: o.fetch ?? globalThis.fetch,
      userAgent,
      timeoutMs: o.timeoutMs ?? 10_000,
      maxBytes: o.maxBytes ?? 2_000_000,
      maxRedirects: o.maxRedirects ?? 3,
    });
    const { failure, ...result } = fetched;
    lastRig = "plain";
    lastFinalUrl = result.finalUrl ?? undefined;

    // Only the page the lookup pointed at is reported, never a site-level endpoint.
    const outcome = REPORTABLE[result.status];
    const fetchedThePage = plan.rule.startsWith("plain_") || plan.rule.startsWith("unknown_");
    if (outcome && fetchedThePage && find.report_token && o.autoReport !== false) {
      try {
        const r = await getClient().reportOutcome({
          reportToken: find.report_token,
          outcome,
          rig: "plain",
          finalUrl: result.finalUrl ?? url,
        });
        result.reported = Boolean(r.accepted && !r.duplicate);
      } catch {
        // Fail open: reporting never breaks the caller.
      }
    }

    // A refusal (401/403/429/challenge) or a 404 ends here. The headless fallback is only for an
    // unverified lane whose plain request failed for a non-refusal reason.
    if (
      result.status === "failed" &&
      failure &&
      FALLBACK_FAILURES.has(failure) &&
      plan.fallback === "open_headless" &&
      o.browseFn
    ) {
      const browsed = await browse("headless", url, o.browseFn);
      return { ...browsed, reason: `${result.reason} ${browsed.reason}` };
    }
    return result;
  }

  async function report(outcome: OutcomeKind, note?: string): Promise<boolean> {
    if (!find.report_token) return false;
    try {
      const r = await getClient().reportOutcome({
        reportToken: find.report_token,
        outcome,
        rig: lastRig,
        finalUrl: lastFinalUrl,
        note,
      });
      return Boolean(r.accepted && !r.duplicate);
    } catch {
      return false;
    }
  }

  return { ...plan, find, execute, report };
}

/**
 * Look up (or take) a /v1/find answer and return one execution plan for it, with `execute()`.
 *
 * ```ts
 * const route = await smartFetchOrBrowse({ site: "amtrak.com", goal: "check train status" });
 * const run = await route.execute({ browseFn: ({ url }) => page.goto(url) });
 * ```
 *
 * Lookup errors are thrown exactly as `findPageUrl` throws them; pass `find` to avoid the lookup.
 */
export async function smartFetchOrBrowse(options: SmartRouteOptions): Promise<SmartRoute> {
  if (options.find) return routeFor(options.find, options);
  if (!options.goal) throw new TypeError("smartFetchOrBrowse needs either `find` or `goal`.");
  const client =
    options.client instanceof AgentCommons
      ? options.client
      : new AgentCommons(options.client ?? {});
  const find = await client.findPageUrl({
    ...options.findOptions,
    site: options.site,
    goal: options.goal,
  });
  return routeFor(find, { ...options, client });
}
