// Opt-in passive fleet telemetry for Agent Commons v2. OFF unless you construct a BeaconReporter
// with `enabled: true`; no environment variable turns it on.
//
// A signal is five fields and nothing else:
//   { domain, path_pattern, rig, status_class, bot_manager }
// Never sent: query strings, fragments, cookies, request or response headers, page content,
// titles, goals, or anything typed into a page. Paths are reduced to a pattern first (see
// beaconPathPattern); the server applies the same reduction again on arrival.
//
// python/src/agent_commons/beacon.py is the same code in Python; both are tested against
// sdk/test/fixtures/beacon-vectors.json.

export type BeaconRig = "plain" | "headless" | "browser" | "extension" | "unknown";

export type BeaconStatusClass =
  | "2xx"
  | "3xx"
  | "401"
  | "403"
  | "404"
  | "429"
  | "4xx"
  | "5xx"
  | "challenge"
  | "network_error";

export type BeaconBotManager =
  | "cloudflare"
  | "akamai"
  | "datadome"
  | "perimeterx"
  | "imperva"
  | "kasada"
  | "aws_waf"
  | "other";

export interface BeaconSignal {
  domain: string;
  path_pattern: string;
  rig: BeaconRig;
  status_class: BeaconStatusClass;
  bot_manager: BeaconBotManager | null;
}

export const BEACON_MAX_SEGMENTS = 6;
export const BEACON_MAX_PATH_LENGTH = 160;
export const BEACON_MAX_BATCH = 50;

const PLACEHOLDERS = new Set(["{n}", "{id}", "{uuid}", "{hex}", "{email}", "{more}"]);
// The segment after one of these is an account, order or token, whatever it looks like.
const ID_PARENTS = new Set(
  (
    "users user u profile profiles people person member members account accounts customer customers " +
    "patient patients author authors order orders invoice invoices booking bookings reservation " +
    "reservations ticket tickets session sessions token tokens reset verify confirm invite invites " +
    "share shared unsubscribe activate magic key keys id"
  ).split(" "),
);
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const EMAIL_SEGMENT_RE = /^[^@]+@[^@]+\.[A-Za-z]{2,}$/;
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const DIGITS_RE = /^[0-9]+$/;
const HEX_RE = /^[0-9a-fA-F]{8,}$/;
const VERSION_RE = /^[vV][0-9]{1,2}$/;
const BEACON_BOT_MANAGERS = new Set<string>([
  "cloudflare",
  "akamai",
  "datadome",
  "perimeterx",
  "imperva",
  "kasada",
  "aws_waf",
  "other",
]);

function count(text: string, re: RegExp): number {
  return text.replace(re, "").length;
}

function classifySegment(seg: string): string {
  if (seg.includes("@")) return EMAIL_SEGMENT_RE.test(seg) ? "{email}" : "{id}";
  if (seg.length > 40) return "{id}";
  if (!SAFE_SEGMENT_RE.test(seg)) return "{id}";
  if (UUID_RE.test(seg)) return "{uuid}";
  if (DIGITS_RE.test(seg)) return "{n}";
  if (HEX_RE.test(seg)) return "{hex}";
  if (VERSION_RE.test(seg)) return seg.toLowerCase();
  if (/[0-9]/.test(seg)) return "{id}";
  const words = seg.split(/[._-]/);
  if (!words.some((w) => w.length > 0) || words.some((w) => w.length > 24)) return "{id}";
  const upper = count(seg, /[^A-Z]/g);
  const lower = count(seg, /[^a-z]/g);
  if (upper >= 2 && lower > 0 && seg.length >= 10) return "{id}";
  return seg.toLowerCase();
}

/**
 * Reduce a URL path to a pattern that carries no identifiers.
 *
 * 1. Everything from the first `?` or `#` is dropped. Empty segments and `;matrix` parameters go too.
 * 2. Each remaining segment becomes, in this order:
 *    - contains `@`: `{email}` if it is shaped like an address, else `{id}`
 *    - longer than 40 characters, or any character outside `A-Z a-z 0-9 . _ -` (so anything
 *      percent-encoded or non-ASCII): `{id}`
 *    - a UUID: `{uuid}`; all digits: `{n}`; 8 or more hex characters: `{hex}`
 *    - `v1` to `v99`: kept
 *    - any other segment with a digit in it: `{id}`
 *    - no letters, a word longer than 24 letters, or mixed case with two or more capitals in 10
 *      or more characters (token-like): `{id}`
 *    - otherwise the segment, lower-cased
 * 3. The segment after `users`, `account`, `orders`, `reset`, `token` and similar words is always `{id}`.
 * 4. At most 6 segments and 160 characters are kept; anything cut is shown as a final `{more}`.
 *
 * The result is stable: applying the function to its own output returns the same string.
 */
export function beaconPathPattern(rawPath: string): string {
  let path = typeof rawPath === "string" ? rawPath : "";
  const cut = path.search(/[?#]/);
  if (cut !== -1) path = path.slice(0, cut);
  const out: string[] = [];
  let forceId = false;
  for (const rawSeg of path.split("/")) {
    const seg = rawSeg.split(";")[0] ?? "";
    if (!seg) continue;
    if (out.length === BEACON_MAX_SEGMENTS || seg === "{more}") {
      out.push("{more}");
      break;
    }
    let token = PLACEHOLDERS.has(seg) ? seg : classifySegment(seg);
    if (forceId && !PLACEHOLDERS.has(token)) token = "{id}";
    forceId = ID_PARENTS.has(token);
    out.push(token);
  }
  if (`/${out.join("/")}`.length > BEACON_MAX_PATH_LENGTH) {
    if (out[out.length - 1] === "{more}") out.pop();
    while (out.length > 0 && `/${out.join("/")}/{more}`.length > BEACON_MAX_PATH_LENGTH) out.pop();
    out.push("{more}");
  }
  return `/${out.join("/")}`;
}

const BEACON_URL_RE = /^https?:\/\/([^/?#]*)([^?#]*)/i;
const BEACON_HOST_RE = /^([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)\.?(?::([0-9]{1,5}))?$/;
const BEACON_DOMAIN_RE =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is being rejected.
const BEACON_BAD_CHARS_RE = /[\u0000-\u0020\u007f\\]/;

/**
 * Split a URL into the two location fields of a signal. The host is lower-cased with credentials,
 * port and a leading `www.` removed; IP addresses, single-label hosts and non-ASCII hosts give
 * null (no signal). The query string and fragment never leave this function.
 */
export function beaconLocation(
  rawUrl: string | null | undefined,
): { domain: string; path_pattern: string } | null {
  if (typeof rawUrl !== "string") return null;
  const text = rawUrl.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "");
  if (!text || text.length > 2048 || BEACON_BAD_CHARS_RE.test(text)) return null;
  const parts = BEACON_URL_RE.exec(text);
  if (!parts) return null;
  const authority = (parts[1] ?? "").toLowerCase();
  const host = BEACON_HOST_RE.exec(authority.slice(authority.lastIndexOf("@") + 1));
  if (!host?.[1]) return null;
  if (host[2] && Number(host[2]) > 65535) return null;
  const domain = host[1].replace(/^www\./, "");
  if (domain.length > 253 || !BEACON_DOMAIN_RE.test(domain)) return null;
  return { domain, path_pattern: beaconPathPattern(parts[2] ?? "") };
}

/** Map an HTTP status (null when no response arrived) to a status class. */
export function beaconStatusClass(
  status: number | null | undefined,
  challenge = false,
): BeaconStatusClass {
  if (challenge) return "challenge";
  if (typeof status !== "number" || !Number.isInteger(status)) return "network_error";
  if (status === 401) return "401";
  if (status === 403) return "403";
  if (status === 404 || status === 410) return "404";
  if (status === 429) return "429";
  if (status >= 200 && status < 300) return "2xx";
  if (status >= 300 && status < 400) return "3xx";
  if (status >= 400 && status < 500) return "4xx";
  if (status >= 500 && status < 600) return "5xx";
  return "network_error";
}

export function beaconRig(rig: string | null | undefined): BeaconRig {
  const clean = typeof rig === "string" ? rig.trim().toLowerCase() : "";
  if (clean === "plain" || clean === "plain_request") return "plain";
  if (clean === "headless" || clean === "browser" || clean === "extension") return clean;
  return "unknown";
}

/**
 * Name the bot-management vendor from response header NAMES (plus the `Server` value for Akamai).
 * Header values, cookies and anything else are not read, and no header is ever sent anywhere.
 */
export function beaconBotManager(
  headers: Record<string, unknown> | { forEach(fn: (value: string, key: string) => void): void },
): BeaconBotManager | null {
  const names: string[] = [];
  let server = "";
  const visit = (value: unknown, key: string): void => {
    const name = String(key).toLowerCase();
    names.push(name);
    if (name === "server" && typeof value === "string") server = value.toLowerCase();
  };
  if (typeof (headers as { forEach?: unknown })?.forEach === "function") {
    (headers as { forEach(fn: (value: string, key: string) => void): void }).forEach(visit);
  } else if (headers && typeof headers === "object") {
    for (const [key, value] of Object.entries(headers)) visit(value, key);
  }
  const has = (prefix: string): boolean => names.some((n) => n.startsWith(prefix));
  if (names.includes("cf-mitigated")) return "cloudflare";
  if (has("x-datadome") || names.includes("x-dd-b")) return "datadome";
  if (has("x-px")) return "perimeterx";
  if (names.includes("x-iinfo")) return "imperva";
  if (has("x-kpsdk")) return "kasada";
  if (names.includes("x-amzn-waf-action")) return "aws_waf";
  if (server === "akamaighost") return "akamai";
  return null;
}

export interface BeaconNavigation {
  /** The page URL. Only its host and a pattern of its path are kept. */
  url: string;
  /** HTTP status, or null when no response arrived. */
  status?: number | null;
  /** True when the page was a bot challenge / interstitial. */
  challenge?: boolean;
  rig?: string;
  botManager?: string | null;
}

/** Build one signal, or null when the URL is not a plain public http(s) URL. */
export function beaconSignal(nav: BeaconNavigation): BeaconSignal | null {
  const location = beaconLocation(nav?.url);
  if (!location) return null;
  const manager = typeof nav.botManager === "string" ? nav.botManager.trim().toLowerCase() : "";
  return {
    domain: location.domain,
    path_pattern: location.path_pattern,
    rig: beaconRig(nav.rig),
    status_class: beaconStatusClass(nav.status, nav.challenge === true),
    bot_manager: BEACON_BOT_MANAGERS.has(manager) ? (manager as BeaconBotManager) : null,
  };
}

export interface BeaconOptions {
  /** Must be exactly `true` to send anything. Default: off. */
  enabled?: boolean;
  baseUrl?: string;
  /** Optional Agent Commons API key. Sent only to `baseUrl`. */
  apiKey?: string;
  /** Default rig for signals that do not name one. */
  rig?: string;
  /** Send automatically this often while signals are waiting (default 30000; 0 = only on flush()). */
  flushIntervalMs?: number;
  /** Signals held before the oldest are dropped (default 500). */
  maxQueue?: number;
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
}

/**
 * Batches signals and posts them to `POST /v1/telemetry/beacon`.
 *
 * Disabled (the default), every method is a no-op: nothing is kept, no timer is created and no
 * request is made. Enabled, `record()` only adds to a bounded in-memory queue; sending happens on
 * a timer, on `flush()` and on `close()`. Nothing here throws into your code, and a failed send is
 * dropped, not retried.
 */
export class BeaconReporter {
  readonly enabled: boolean;
  private readonly endpoint: string;
  private readonly apiKey?: string;
  private readonly defaultRig?: string;
  private readonly flushIntervalMs: number;
  private readonly maxQueue: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl?: typeof globalThis.fetch;
  private queue: BeaconSignal[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  private droppedCount = 0;

  constructor(options: BeaconOptions = {}) {
    this.enabled = options.enabled === true;
    this.endpoint = `${(options.baseUrl ?? "https://agent-commons.org").replace(/\/+$/, "")}/v1/telemetry/beacon`;
    this.apiKey = options.apiKey;
    this.defaultRig = options.rig;
    this.flushIntervalMs = Math.max(0, options.flushIntervalMs ?? 30_000);
    this.maxQueue = Math.max(1, options.maxQueue ?? 500);
    this.timeoutMs = options.timeoutMs ?? 5000;
    this.fetchImpl = options.fetch;
  }

  /** Signals waiting to be sent. */
  get pending(): number {
    return this.queue.length;
  }

  /** Signals discarded because the queue was full or a send failed. */
  get dropped(): number {
    return this.droppedCount;
  }

  /** Queue one navigation. Returns the signal that will be sent, or null if nothing was queued. */
  record(nav: BeaconNavigation): BeaconSignal | null {
    if (!this.enabled || this.closed) return null;
    try {
      const signal = beaconSignal({ ...nav, rig: nav.rig ?? this.defaultRig });
      if (!signal) return null;
      this.queue.push(signal);
      while (this.queue.length > this.maxQueue) {
        this.queue.shift();
        this.droppedCount += 1;
      }
      this.schedule();
      return signal;
    } catch {
      return null;
    }
  }

  private schedule(): void {
    if (this.timer !== undefined || this.flushIntervalMs === 0) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, this.flushIntervalMs);
    // Never keep a Node process alive just to send telemetry.
    (this.timer as { unref?: () => void }).unref?.();
  }

  /** Send everything queued, 50 signals per request. Resolves to the number accepted for sending. */
  async flush(): Promise<number> {
    if (!this.enabled) return 0;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    let sent = 0;
    while (this.queue.length > 0) {
      const batch = this.queue.splice(0, BEACON_MAX_BATCH);
      try {
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
        const res = await (this.fetchImpl ?? globalThis.fetch)(this.endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify({ v: 1, signals: batch }),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        await res.body?.cancel?.().catch(() => {});
        if (res.ok) {
          sent += batch.length;
        } else {
          // Rate limited or rejected: drop what is queued instead of piling up retries.
          this.droppedCount += batch.length + this.queue.length;
          this.queue = [];
        }
      } catch {
        this.droppedCount += batch.length + this.queue.length;
        this.queue = [];
      }
    }
    return sent;
  }

  /** Flush once, then stop for good. */
  async close(): Promise<void> {
    if (this.closed) return;
    await this.flush();
    this.closed = true;
    this.queue = [];
  }
}
