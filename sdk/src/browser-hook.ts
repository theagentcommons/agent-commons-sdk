// Thin Playwright browser hook for Agent Commons v2.
// Structural Playwright types keep @theagentcommons/sdk free of a hard playwright dependency.
// Wraps navigation to call /v1/find before opening pages and auto-reports objective failures
// (404 / blocked / needs_login) so broken URLs are held immediately, while leaving
// semantic outcomes (ok / wrong_page) to the caller via hook.reportLast().
// Pages that load but look wrong (a "not found" title, a deep link that lands on the home page)
// and weak matches (home/search fallbacks) are never reported automatically, as "ok" or otherwise.
import { EndpointSniffer, type SniffablePageLike } from "./endpoint-sniffer.js";
import { AgentCommons, type ClientOptions, type FindResult, type OutcomeKind } from "./index.js";

export interface PlaywrightResponseLike {
  status(): number;
  url(): string;
}

export interface PlaywrightPageLike extends SniffablePageLike {
  url(): string;
  title(): Promise<string>;
  goto(
    url: string,
    options?: {
      waitUntil?: "load" | "domcontentloaded" | "networkidle" | "commit";
      timeout?: number;
    },
  ): Promise<PlaywrightResponseLike | null>;
}

export interface BrowserHookOptions {
  /** Existing AgentCommons client, or ClientOptions to construct one. */
  client?: AgentCommons | ClientOptions;
  /** Execution rig label reported to Agent Commons (default: "browser"). */
  rig?: string;
  /** Default storeGoal flag (default: true; pass false to opt out of goal logging). */
  storeGoal?: boolean;
  /** Auto-report objective failures (404, blocked, needs_login) after navigation (default: true). */
  autoReport?: boolean;
  /** When gotoGoal hits 404/blocked/needs_login, automatically request Plan B via previous and open it once (default: false). */
  retryOnFailure?: boolean;
  /** When a direct goto() returns 404, try /v1/find once for a same-site recovery URL. */
  recoverOn404?: boolean;
  /**
   * Notice public same-site JSON endpoints the opened page loads, and send at most one URL per
   * navigation (host + path only) with the next "ok"/"wrong_page" report (default: false).
   */
  sniffDataEndpoints?: boolean;
}

/** Why a page that loaded is not trusted as "ok". */
export type NavigationSuspect = "soft_404" | "root_redirect";

export interface NavigateGoalResult {
  find: FindResult | null;
  response: PlaywrightResponseLike | null;
  finalUrl: string;
  /** Classified outcome, or null when inconclusive (same-page navigation, 5xx, or a suspect page). */
  outcome: OutcomeKind | null;
  reported: boolean;
  /**
   * Set when the page loaded but nothing is reported for it automatically:
   * - `soft_404`: the page title says the page was not found.
   * - `root_redirect`: a deep link landed on the site's home page.
   * - `fallback_match`: the lookup had no matching page and returned a home or search fallback.
   * Call `reportLast()` yourself once you know whether the page answered the goal.
   */
  suspect: NavigationSuspect | "fallback_match" | null;
}

const CHALLENGE_TITLE =
  /just a moment|attention required|access denied|verify you are human|are you a robot|pardon our interruption|bot verification/i;
const LOGIN_PATH = /\/(login|log-in|signin|sign-in|auth\/login|account\/login)\b/i;
const GOAL_WANTS_LOGIN = /\b(log\s*in|sign\s*in|login|signin)\b/i;
const UNFILLED_SLOT = /\{[^}]+\}/;
// Matched against the lower-cased title. Each alternative is a whole "page not found" phrase;
// a bare "404" only counts when it is the title's first word and is followed by a separator.
const SOFT_404_TITLE =
  /^\s*(?:error\s+)?404\s*(?:$|[-:|]|\u2013|\u2014|\u00b7|not\s+found|error|page)|^\s*(?:page\s+)?not\s+found\s*(?:$|[-:|!.]|\u2013|\u2014|\u00b7)|\bpage\s+(?:not\s+found|cannot\s+be\s+found|can(?:'|\u2019)?t\s+be\s+found|could\s+not\s+be\s+found|couldn(?:'|\u2019)?t\s+be\s+found|does\s+not\s+exist|doesn(?:'|\u2019)?t\s+exist|no\s+longer\s+exists)\b|seite\s+(?:wurde\s+)?nicht\s+gefunden|page\s+non\s+trouv|page\s+introuvable|p[a\u00e1]gina\s+no\s+encontrada|p[a\u00e1]gina\s+n[a\u00e3]o\s+encontrada|pagina\s+non\s+trovata|pagina\s+niet\s+gevonden/;
// A goal that is itself about error pages (e.g. docs for HTTP 404) makes such a title expected.
const GOAL_ABOUT_NOT_FOUND = /\b404\b|not\s+found|error\s+(?:page|code)|status\s+code/i;
const URL_PATH_AND_HASH = /^https?:\/\/[^/?#]*([^?#]*)(?:\?[^#]*)?(#.*)?$/i;
const LOCALE_PREFIX = /^\/[a-z]{2}(?:[-_][a-z]{2})?(?=\/|$)/i;
const NO_AUTO_OK_MATCH_QUALITY = new Set(["home_fallback", "search_fallback"]);
const AUTO_REPORT_OUTCOMES = new Set<OutcomeKind>(["404", "blocked", "needs_login"]);
const TWO_PART_TLDS = new Set([
  "co.uk",
  "org.uk",
  "gov.uk",
  "ac.uk",
  "com.au",
  "org.au",
  "gov.au",
  "co.jp",
  "or.jp",
  "co.nz",
  "com.br",
  "co.in",
  "com.mx",
]);

const attachedPages = new WeakSet<PlaywrightPageLike>();

/** Path of a URL with any leading locale segment (`/en`, `/pt-br`) and trailing slashes removed. */
function pathBelowRoot(url: string): { path: string; hashRoute: boolean } | null {
  const m = URL_PATH_AND_HASH.exec(url);
  if (!m) return null;
  const path = (m[1] ?? "").replace(LOCALE_PREFIX, "").replace(/\/+$/, "");
  return { path, hashRoute: /^#[/!]/.test(m[2] ?? "") };
}

/** Lower-case and collapse all whitespace (including non-breaking spaces) to single spaces. */
function fold(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * Spot a page that loaded (2xx/3xx) but should not be trusted as "ok":
 * - `soft_404`: the title (or heading, if you pass one) says the page was not found.
 * - `root_redirect`: `requestedUrl` was a deep link and `finalUrl` is the site's home page
 *   (optionally under a locale prefix). Hash-routed home URLs (`/#/route`) are not flagged.
 * Returns null when neither applies.
 */
export function navigationSuspect(input: {
  finalUrl: string;
  requestedUrl?: string;
  title?: string;
  heading?: string;
  goal?: string;
}): NavigationSuspect | null {
  const { finalUrl, requestedUrl, title = "", heading = "", goal = "" } = input;
  if (
    !GOAL_ABOUT_NOT_FOUND.test(goal) &&
    (SOFT_404_TITLE.test(fold(title)) || SOFT_404_TITLE.test(fold(heading)))
  ) {
    return "soft_404";
  }
  if (requestedUrl) {
    const requested = pathBelowRoot(requestedUrl);
    const landed = pathBelowRoot(finalUrl);
    if (requested?.path && landed && !landed.path && !landed.hashRoute) return "root_redirect";
  }
  return null;
}

/** Classify a Playwright navigation response + final URL + page title into an Agent Commons outcome.
 * Returns null for inconclusive results (same-page null response, 5xx server error, or a page that
 * loaded but looks like a soft 404 or a deep-link-to-home redirect; see `navigationSuspect`) so good
 * URLs are not penalized and bad ones are not confirmed. */
export function classifyNavigationOutcome(input: {
  status: number | null;
  finalUrl: string;
  title?: string;
  goal?: string;
  /** URL passed to goto(); enables deep-link-to-home redirect detection. */
  requestedUrl?: string;
  /** Main heading text, if you have it; checked like the title. */
  heading?: string;
}): OutcomeKind | null {
  const { status, finalUrl, title = "", goal = "" } = input;
  if (status === 404 || status === 410) return "404";
  if (status === 403 || status === 429 || CHALLENGE_TITLE.test(title)) return "blocked";
  if (status === 401) return "needs_login";
  if (LOGIN_PATH.test(finalUrl) && !GOAL_WANTS_LOGIN.test(goal)) return "needs_login";
  if (status === null || status >= 500) return null;
  if (status >= 200 && status < 400) return navigationSuspect(input) ? null : "ok";
  return null;
}

/** True when /v1/find said it had no matching page (older servers omit the field: false). */
function isFallbackMatch(find: FindResult | null | undefined): boolean {
  return Boolean(find?.match_quality && NO_AUTO_OK_MATCH_QUALITY.has(find.match_quality));
}

function domainFromUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

function registrableSite(host: string): string {
  const parts = host
    .toLowerCase()
    .replace(/^www\./, "")
    .split(".")
    .filter(Boolean);
  if (parts.length <= 2) return parts.join(".");
  const lastTwo = parts.slice(-2).join(".");
  if (TWO_PART_TLDS.has(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join(".");
  }
  return lastTwo;
}

function sameSite(urlA: string, urlB: string): boolean {
  const hostA = domainFromUrl(urlA);
  const hostB = domainFromUrl(urlB);
  if (!hostA || !hostB) return false;
  if (hostA === hostB) return true;
  return registrableSite(hostA) === registrableSite(hostB);
}

function isReadyUrl(url: string | undefined | null): url is string {
  return Boolean(url && /^https?:\/\//i.test(url) && !UNFILLED_SLOT.test(url));
}

export interface AgentCommonsBrowserHook {
  /** Underlying AgentCommons client. */
  readonly client: AgentCommons;
  /** Look up the best URL for (site, goal) via /v1/find, navigate with Playwright, and auto-report clear failures. */
  gotoGoal(
    site: string,
    goal: string,
    opts?: {
      fallbackUrl?: string;
      waitUntil?: "load" | "domcontentloaded" | "networkidle" | "commit";
      timeout?: number;
      storeGoal?: boolean;
    },
  ): Promise<NavigateGoalResult>;
  /** Report an explicit outcome (e.g. "ok" or "wrong_page") and optional semantic gotcha for the most recent navigation. */
  reportLast(outcome: OutcomeKind, note?: string): Promise<boolean>;
  /** Restore original page.goto and allow re-attaching a hook to this page. */
  detach(): void;
}

/**
 * Attach Agent Commons to a Playwright Page:
 * - Use `hook.gotoGoal(site, goal)` to resolve via `/v1/find` and auto-report `404`/`blocked`/`needs_login`.
 * - Call `hook.reportLast("ok")` or `hook.reportLast("wrong_page")` once the agent confirms the page.
 * - Optionally wraps `page.goto()` when `recoverOn404: true` so 404 navigations can query `/v1/find`.
 */
export function attachAgentCommons(
  page: PlaywrightPageLike,
  options: BrowserHookOptions = {},
): AgentCommonsBrowserHook {
  if (attachedPages.has(page)) {
    throw new Error("Agent Commons hook is already attached to this page; call detach() first.");
  }
  attachedPages.add(page);

  const rig = options.rig ?? "browser";
  const autoReport = options.autoReport ?? true;
  const retryOnFailure = options.retryOnFailure ?? false;
  const client =
    options.client instanceof AgentCommons
      ? options.client
      : new AgentCommons({ rig, storeGoal: options.storeGoal, ...(options.client ?? {}) });

  const originalGoto = page.goto.bind(page);
  const sniffer = options.sniffDataEndpoints === true ? new EndpointSniffer(page) : null;
  let lastToken: string | null = null;
  let lastFinalUrl: string | null = null;
  let pendingPrevious:
    | { report_token: string; outcome: OutcomeKind; final_url?: string; note?: string }
    | undefined;

  /** Sniffed endpoint for this token's navigation, only when the page itself loaded normally. */
  function endpointFor(token: string, outcome: OutcomeKind): string | undefined {
    return outcome === "ok" || outcome === "wrong_page" ? sniffer?.candidateFor(token) : undefined;
  }

  async function report(
    token: string,
    outcome: OutcomeKind,
    finalUrl: string,
    note?: string,
  ): Promise<boolean> {
    try {
      const r = await client.reportOutcome({
        reportToken: token,
        outcome,
        rig,
        finalUrl,
        note,
        dataEndpoint: endpointFor(token, outcome),
      });
      return Boolean(r.accepted && !r.duplicate);
    } catch {
      // Fail open: reporting must never break browsing.
      return false;
    }
  }

  /** Keep sniffing only when a new page really opened and looks fine. */
  function settleSniffer(
    token: string,
    response: PlaywrightResponseLike | null,
    outcome: OutcomeKind | null,
  ): void {
    if (response && outcome === "ok") sniffer?.confirm(token, response.url());
    else sniffer?.stop();
  }

  async function gotoGoal(
    site: string,
    goal: string,
    opts: {
      fallbackUrl?: string;
      waitUntil?: "load" | "domcontentloaded" | "networkidle" | "commit";
      timeout?: number;
      storeGoal?: boolean;
    } = {},
  ): Promise<NavigateGoalResult> {
    const currentUrl = page.url();
    const dataEndpoint =
      pendingPrevious && endpointFor(pendingPrevious.report_token, pendingPrevious.outcome);
    const find = await client.tryFindPageUrl({
      site,
      goal,
      currentUrl: /^https?:\/\//.test(currentUrl) ? currentUrl : undefined,
      rig,
      storeGoal: opts.storeGoal ?? options.storeGoal,
      previous:
        pendingPrevious && dataEndpoint
          ? { ...pendingPrevious, data_endpoint: dataEndpoint }
          : pendingPrevious,
    });
    pendingPrevious = undefined;
    sniffer?.stop();

    const openedFindUrl = Boolean(find?.ready && isReadyUrl(find.url));
    const readyFallback = find?.fallbacks.find((f) => isReadyUrl(f.url))?.url;
    const homeUrl = `https://${site.replace(/^https?:\/\//i, "").split("/")[0]}`;
    const targetUrl = openedFindUrl
      ? (find?.url as string)
      : (opts.fallbackUrl ?? readyFallback ?? homeUrl);

    lastToken = null;
    lastFinalUrl = null;
    if (openedFindUrl && find?.report_token) sniffer?.begin(find.report_token, find.site);
    const response = await originalGoto(targetUrl, {
      waitUntil: opts.waitUntil ?? "domcontentloaded",
      timeout: opts.timeout,
    });
    const finalUrl = response?.url() || page.url() || targetUrl;
    const title = await page.title().catch(() => "");
    const outcome = classifyNavigationOutcome({
      status: response ? response.status() : null,
      finalUrl,
      title,
      goal,
      requestedUrl: targetUrl,
    });
    const loaded = (r: PlaywrightResponseLike | null): boolean =>
      Boolean(r && r.status() >= 200 && r.status() < 400);
    let suspect: NavigateGoalResult["suspect"] = loaded(response)
      ? navigationSuspect({ finalUrl, requestedUrl: targetUrl, title, goal })
      : null;
    if (!suspect && outcome === "ok" && openedFindUrl && isFallbackMatch(find)) {
      suspect = "fallback_match";
    }

    if (find?.report_token) settleSniffer(find.report_token, response, outcome);

    let activeFind = find;
    let activeResponse = response;
    let activeFinalUrl = finalUrl;
    let activeOutcome = outcome;

    // Only associate a report_token when we actually navigated to find.url.
    lastToken = openedFindUrl ? (find?.report_token ?? null) : null;
    lastFinalUrl = finalUrl;

    let reported = false;
    if (openedFindUrl && find?.report_token && outcome && AUTO_REPORT_OUTCOMES.has(outcome)) {
      if (retryOnFailure) {
        // Plan-B recovery: report the failure via previous AND fetch the next-best URL in one call.
        const planB = await client.tryFindPageUrl({
          site: find.site || site,
          goal,
          currentUrl: finalUrl,
          rig,
          storeGoal: opts.storeGoal ?? options.storeGoal,
          previous: { report_token: find.report_token, outcome, final_url: finalUrl },
        });
        reported = Boolean(planB);
        lastToken = null;
        if (
          planB?.ready &&
          isReadyUrl(planB.url) &&
          planB.url !== targetUrl &&
          sameSite(planB.url, targetUrl)
        ) {
          activeFind = planB;
          if (planB.report_token) sniffer?.begin(planB.report_token, planB.site);
          activeResponse = await originalGoto(planB.url, {
            waitUntil: opts.waitUntil ?? "domcontentloaded",
            timeout: opts.timeout,
          });
          activeFinalUrl = activeResponse?.url() || page.url() || planB.url;
          const retryTitle = await page.title().catch(() => "");
          activeOutcome = classifyNavigationOutcome({
            status: activeResponse ? activeResponse.status() : null,
            finalUrl: activeFinalUrl,
            title: retryTitle,
            goal,
            requestedUrl: planB.url,
          });
          suspect = loaded(activeResponse)
            ? navigationSuspect({
                finalUrl: activeFinalUrl,
                requestedUrl: planB.url,
                title: retryTitle,
                goal,
              })
            : null;
          if (!suspect && activeOutcome === "ok" && isFallbackMatch(planB)) {
            suspect = "fallback_match";
          }
          if (planB.report_token) settleSniffer(planB.report_token, activeResponse, activeOutcome);
          lastToken = planB.report_token ?? null;
          lastFinalUrl = activeFinalUrl;
          if (activeOutcome === "ok" && planB.report_token && !isFallbackMatch(planB)) {
            pendingPrevious = {
              report_token: planB.report_token,
              outcome: "ok",
              final_url: activeFinalUrl,
            };
          } else if (
            autoReport &&
            planB.report_token &&
            activeOutcome &&
            AUTO_REPORT_OUTCOMES.has(activeOutcome)
          ) {
            const ok2 = await report(planB.report_token, activeOutcome, activeFinalUrl);
            if (ok2) lastToken = null;
          }
        }
      } else if (autoReport) {
        reported = await report(find.report_token, outcome, finalUrl);
        if (reported) lastToken = null;
      } else {
        pendingPrevious = { report_token: find.report_token, outcome, final_url: finalUrl };
      }
    } else if (openedFindUrl && find?.report_token && outcome === "ok" && !isFallbackMatch(find)) {
      // Lazily piggyback "ok" onto the next gotoGoal call without burning lastToken,
      // so an explicit reportLast("wrong_page", note) still takes precedence.
      // Never for a home/search fallback: the page opening says nothing about the goal.
      pendingPrevious = { report_token: find.report_token, outcome: "ok", final_url: finalUrl };
    }

    return {
      find: activeFind,
      response: activeResponse,
      finalUrl: activeFinalUrl,
      outcome: activeOutcome,
      reported,
      suspect,
    };
  }

  if (options.recoverOn404) {
    page.goto = async (url, gotoOpts) => {
      const resp = await originalGoto(url, gotoOpts);
      if (resp && resp.status() === 404) {
        const domain = domainFromUrl(url);
        if (domain) {
          const hit = await client.tryFindPageUrl({
            site: domain,
            goal: new URL(url).pathname.replace(/[-_/]+/g, " ").trim() || "home",
            currentUrl: url,
            rig,
            // Paths from arbitrary 404 URLs can contain user IDs or names; never store them.
            storeGoal: false,
          });
          if (hit?.ready && isReadyUrl(hit.url) && hit.url !== url && sameSite(hit.url, url)) {
            if (hit.report_token) sniffer?.begin(hit.report_token, hit.site);
            const retryResp = await originalGoto(hit.url, gotoOpts);
            const finalUrl = retryResp?.url() || page.url() || hit.url;
            const title = await page.title().catch(() => "");
            const outcome = classifyNavigationOutcome({
              status: retryResp ? retryResp.status() : null,
              finalUrl,
              title,
              requestedUrl: hit.url,
            });
            if (hit.report_token) settleSniffer(hit.report_token, retryResp, outcome);
            lastToken = hit.report_token ?? null;
            lastFinalUrl = finalUrl;
            if (autoReport && hit.report_token && outcome && AUTO_REPORT_OUTCOMES.has(outcome)) {
              const ok = await report(hit.report_token, outcome, finalUrl);
              if (ok) lastToken = null;
            }
            return retryResp;
          }
        }
      }
      return resp;
    };
  }

  return {
    client,
    gotoGoal,
    async reportLast(outcome: OutcomeKind, note?: string): Promise<boolean> {
      if (!lastToken) return false;
      const ok = await report(lastToken, outcome, lastFinalUrl ?? page.url(), note);
      if (ok) {
        lastToken = null;
        pendingPrevious = undefined;
        sniffer?.stop();
      }
      return ok;
    },
    detach() {
      sniffer?.detach();
      page.goto = originalGoto;
      attachedPages.delete(page);
    },
  };
}
