// Opt-in passive discovery of public JSON endpoints for the browser hook.
// Forwards URLs seen in a user's browser session, so every check fails closed: anything that
// cannot be read or looks personal is dropped. Only `https://host/path` ever leaves this module.
// Keep in step with python/src/agent_commons/endpoint_sniffer.py.

/** Page event surface used by the sniffer (structural; satisfied by a Playwright `Page`). */
export interface SniffablePageLike {
  mainFrame?(): unknown;
  on?(event: "request" | "response" | "framenavigated", listener: (arg: unknown) => void): unknown;
  off?(event: "request" | "response" | "framenavigated", listener: (arg: unknown) => void): unknown;
}

interface RequestLike {
  url(): string;
  method(): string;
  frame(): unknown;
  headers?(): unknown;
  allHeaders?(): unknown;
}

interface ResponseLike {
  url(): string;
  status(): number;
  headers(): Record<string, string>;
  request(): RequestLike;
}

const MAX_URL_LENGTH = 512;
const MAX_TRACKED_REQUESTS = 256;

// No port (except :443), userinfo, query, fragment, percent-escapes, "@" or ";" can match.
const CLEAN_URL = /^https:\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?::443)?(\/[A-Za-z0-9._~/-]+)$/;

// Hosts whose subdomains belong to unrelated owners, so "same site" means nothing at this level.
const COUNTRY_SUFFIX = /^(?:ac|co|com|edu|gov|ne|net|or|org)\.[a-z]{2}$/;
const SHARED_HOSTS = new Set([
  "amazonaws.com",
  "appspot.com",
  "azurewebsites.net",
  "blogspot.com",
  "cloudfront.net",
  "firebaseapp.com",
  "fly.dev",
  "github.io",
  "gitlab.io",
  "glitch.me",
  "herokuapp.com",
  "myshopify.com",
  "netlify.app",
  "onrender.com",
  "pages.dev",
  "replit.app",
  "surge.sh",
  "tumblr.com",
  "vercel.app",
  "web.app",
  "weebly.com",
  "wixsite.com",
  "wordpress.com",
  "workers.dev",
]);

/** Matched anywhere in a segment once separators are removed ("my-account", "userInfo", "users"). */
const SENSITIVE_STEM =
  /account|admin|auth(?!or(?!i[sz]))|basket(?!ball)|billing|cartitem|checkout|credential|csrf|customer|identity|inbox|invoice|jwt|login|logon|logout|member|mycart|myorder|notification|orderhistory|orderstatus|passwd|password|patient|payment|payout|personal|private|profile|purchase|register|secret|session|shoppingcart|signin|signon|signout|signup|subscriber|subscription|token|transaction|user|wallet|wishlist|xsrf/;
/** Matched only as whole words, because they appear inside harmless words. */
const SENSITIVE_WORD =
  /^(?:2fa|address|addresses|bag|cart|carts|email|emails|me|message|messages|mfa|mine|minicart|my|order|orders|otp|pay|phone|phones|pin|self|sid|sso|uid|whoami)$/;

const AUTH_HEADER =
  /auth|token|api-?key|session|secret|credential|csrf|xsrf|jwt|dpop|signature|user-?id|account|customer|member/;
const AUTH_COOKIE =
  /sess|auth|token|jwt|login|logged|sso|user|account|member|customer|identity|credential|secret|passw|csrf|xsrf|(?:^|[^a-z])s?[su]id(?:[^a-z]|$)/;
const ANALYTICS_COOKIE = /^(?:_ga|_gid$|_gcl|_hj|_uet|_fbp$|optimizely|ajs_anonymous)/;

/** True when a path segment (or subdomain label) looks private, or like an ID, name or token. */
function isPrivateSegment(segment: string): boolean {
  if (segment.startsWith("~")) return true;
  const words = segment
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/);
  if (words.some((w) => SENSITIVE_WORD.test(w))) return true;
  if (SENSITIVE_STEM.test(segment.toLowerCase().replace(/[^a-z0-9]/g, ""))) return true;
  // Numeric IDs, phone numbers, UUIDs, dates.
  if ((segment.match(/[0-9]/g) ?? []).length >= 6) return true;
  return segment.split(/[^A-Za-z0-9]+/).some((run) => {
    if (/^[A-Z0-9]{5,}$/.test(run) && /[A-Z]/.test(run)) return true; // booking-code style
    if (/^[0-9a-f]{16,}$/i.test(run) || run.startsWith("eyJ") || run.length > 40) return true;
    if (run.length >= 10 && /[0-9]/.test(run) && /[A-Za-z]/.test(run)) return true;
    const upper = (run.match(/[A-Z]/g) ?? []).length;
    return run.length >= 16 && upper * 3 >= run.length;
  });
}

function withinSite(host: string, site: string): boolean {
  return host === site || host.endsWith(`.${site}`);
}

function normalizeSite(site: string): string | null {
  const clean = site
    .trim()
    .toLowerCase()
    .replace(/^www\./, "");
  if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(clean)) return null;
  return COUNTRY_SUFFIX.test(clean) || SHARED_HOSTS.has(clean) ? null : clean;
}

/** Return the URL if it is safe to forward as a candidate public endpoint of `site`, else null. */
export function cleanEndpointCandidate(rawUrl: string, site: string): string | null {
  const cleanSite = normalizeSite(site);
  if (!cleanSite || rawUrl.length > MAX_URL_LENGTH) return null;
  const match = CLEAN_URL.exec(rawUrl);
  const host = match?.[1];
  const path = match?.[2];
  if (!host || !path || !withinSite(host, cleanSite)) return null;
  const subdomains = host.slice(0, -cleanSite.length).split(".");
  if ([...subdomains, ...path.split("/")].some((s) => s && isPrivateSegment(s))) return null;
  return `https://${host}${path}`;
}

/** True only when headers are readable and none of them identifies or authenticates the user. */
export function headersLookAnonymous(headers: unknown): boolean {
  if (!headers || typeof headers !== "object") return false;
  for (const [rawName, value] of Object.entries(headers)) {
    const name = rawName.toLowerCase();
    if (name.startsWith(":")) continue; // HTTP/2 pseudo-headers such as :authority
    if (name === "cookie") {
      const names = String(value)
        .split(";")
        .map((c) => (c.split("=")[0] ?? "").trim().toLowerCase());
      if (names.some((c) => AUTH_COOKIE.test(c) && !ANALYTICS_COOKIE.test(c))) return false;
    } else if (AUTH_HEADER.test(name)) {
      return false;
    }
  }
  return true;
}

/** Host + path identity of a page, ignoring query and fragment. */
function pageKey(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl);
    return u.protocol === "https:" ? `${u.host}${u.pathname}` : null;
  } catch {
    return null;
  }
}

/** One navigation opened with a report token. Requests are only tracked while its page is live. */
interface NavigationWindow {
  token: string;
  site: string;
  landedKey: string | null;
  confirmed: boolean;
  live: boolean;
  requests: Set<unknown>;
  candidate: string | null;
}

export class EndpointSniffer {
  private current: NavigationWindow | null = null;

  constructor(private readonly page: SniffablePageLike) {
    try {
      page.on?.("request", this.onRequest);
      page.on?.("response", this.onResponse);
      page.on?.("framenavigated", this.onFrameNavigated);
    } catch {
      this.detach();
    }
  }

  /** Call immediately before navigating to a URL that carries `token`. */
  begin(token: string, site: string): void {
    this.current = {
      token,
      site,
      landedKey: null,
      confirmed: false,
      live: true,
      requests: new Set(),
      candidate: null,
    };
  }

  /** Call once the navigation resolved to a good page; without this no candidate is released. */
  confirm(token: string, finalUrl: string): void {
    const win = this.current;
    if (win?.token !== token) return;
    if (win.landedKey !== null && win.landedKey === pageKey(finalUrl)) win.confirmed = true;
    else this.stop();
  }

  stop(): void {
    this.current = null;
  }

  candidateFor(token: string): string | undefined {
    const win = this.current;
    return win?.confirmed && win.token === token ? (win.candidate ?? undefined) : undefined;
  }

  detach(): void {
    this.stop();
    for (const [event, listener] of [
      ["request", this.onRequest],
      ["response", this.onResponse],
      ["framenavigated", this.onFrameNavigated],
    ] as const) {
      try {
        this.page.off?.(event, listener);
      } catch {
        // The page may already be closed.
      }
    }
  }

  private isMainFrame(frame: unknown): boolean {
    return Boolean(frame) && frame === this.page.mainFrame?.();
  }

  private readonly onFrameNavigated = (frame: unknown): void => {
    const win = this.current;
    if (!win?.live) return;
    try {
      if (!this.isMainFrame(frame)) return;
      const key = pageKey((frame as { url(): string }).url());
      if (win.landedKey === null && key) win.landedKey = key;
      // Router init often re-sets the same URL; any other page ends the window.
      else if (win.landedKey === null || key !== win.landedKey) win.live = false;
    } catch {
      win.live = false;
    }
  };

  // Tracking requests from their start is what separates this page's responses from
  // late ones that the previous page asked for.
  private readonly onRequest = (raw: unknown): void => {
    const win = this.current;
    if (!win?.live || win.landedKey === null || win.candidate) return;
    try {
      const req = raw as RequestLike;
      if (win.requests.size >= MAX_TRACKED_REQUESTS || req.method() !== "GET") return;
      if (!cleanEndpointCandidate(req.url(), win.site) || !this.isMainFrame(req.frame())) return;
      win.requests.add(raw);
    } catch {
      // Unreadable request: ignore it.
    }
  };

  private readonly onResponse = (raw: unknown): void => {
    const win = this.current;
    if (win?.live && !win.candidate) void this.inspect(win, raw as ResponseLike);
  };

  private async inspect(win: NavigationWindow, res: ResponseLike): Promise<void> {
    try {
      const req = res.request();
      if (!win.requests.delete(req) || res.status() !== 200) return;
      const contentType = Object.entries(res.headers()).find(
        ([name]) => name.toLowerCase() === "content-type",
      )?.[1];
      if (!contentType?.toLowerCase().includes("application/json")) return;
      const url = cleanEndpointCandidate(res.url(), win.site);
      if (!url) return;
      // allHeaders() includes cookies and HTTP auth; headers() omits them.
      const headers = await (req.allHeaders ? req.allHeaders() : req.headers?.());
      if (!headersLookAnonymous(headers)) return;
      if (this.current === win && win.live && !win.candidate) win.candidate = url;
    } catch {
      // Fail closed, and never break the user's page.
    }
  }
}
