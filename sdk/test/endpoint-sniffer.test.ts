import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  attachAgentCommons,
  type BrowserHookOptions,
  type PlaywrightPageLike,
} from "../src/browser-hook.js";
import { cleanEndpointCandidate, headersLookAnonymous } from "../src/endpoint-sniffer.js";
import { AgentCommons } from "../src/index.js";

const cases = JSON.parse(
  readFileSync(new URL("./fixtures/endpoint-candidates.json", import.meta.url), "utf8"),
) as {
  accept: [string, string][];
  reject: [string, string][];
  anonymousHeaders: unknown[];
  identifiedHeaders: unknown[];
};

const HOME = "https://www.example.com/start";
const API = "https://api.example.com/v1/stations";

interface FetchSpec {
  method?: string;
  status?: number;
  type?: string;
  headers?: unknown;
  frame?: unknown;
  noAllHeaders?: boolean;
}

/** Fake page that emits events in Playwright's order: framenavigated on commit, then subresources. */
class FakePage implements PlaywrightPageLike {
  current = "about:blank";
  frame = { url: () => this.current };
  listeners = new Map<string, Set<(arg: unknown) => void>>();
  status = 200;
  redirectTo: string | null = null;
  beforeCommit: (() => void) | null = null;
  failGoto = false;

  url = () => this.current;
  title = async () => "OK";
  mainFrame = () => this.frame;
  on(event: string, fn: (arg: unknown) => void) {
    this.listeners.set(event, (this.listeners.get(event) ?? new Set()).add(fn));
  }
  off(event: string, fn: (arg: unknown) => void) {
    this.listeners.get(event)?.delete(fn);
  }
  emit(event: string, arg: unknown) {
    for (const fn of this.listeners.get(event) ?? []) fn(arg);
  }
  listenerCount() {
    return [...this.listeners.values()].reduce((n, s) => n + s.size, 0);
  }
  commit(url: string) {
    this.current = url;
    this.emit("framenavigated", this.frame);
  }
  async goto(url: string) {
    this.beforeCommit?.();
    if (this.failGoto) throw new Error("net::ERR_FAILED");
    const landed = this.redirectTo ?? url;
    this.commit(landed);
    return { status: () => this.status, url: () => landed };
  }
  startRequest(url: string, spec: FetchSpec = {}) {
    const headers = "headers" in spec ? spec.headers : { cookie: "theme=dark" };
    const request = {
      url: () => url,
      method: () => spec.method ?? "GET",
      frame: () => spec.frame ?? this.frame,
      headers: () => headers,
      ...(spec.noAllHeaders ? {} : { allHeaders: async () => headers }),
    };
    this.emit("request", request);
    return () =>
      this.emit("response", {
        url: () => url,
        status: () => spec.status ?? 200,
        headers: () => ({ "content-type": spec.type ?? "application/json; charset=utf-8" }),
        request: () => request,
      });
  }
  async load(url: string, spec: FetchSpec = {}) {
    this.startRequest(url, spec)();
    await settle();
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function setup(options: Partial<BrowserHookOptions> = { sniffDataEndpoints: true }) {
  const finds: Record<string, unknown>[] = [];
  const reports: Record<string, unknown>[] = [];
  const fakeFetch: typeof fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    if (!String(url).endsWith("/v1/find")) {
      reports.push(body);
      return Response.json({ accepted: true });
    }
    finds.push(body);
    return Response.json({
      site: "example.com",
      mapped: true,
      way_in: "",
      url: finds.length === 1 ? HOME : `https://www.example.com/page-${finds.length}`,
      ready: true,
      notes: "",
      fallbacks: [],
      report_token: `t${finds.length}`,
      report_url: "",
      cached: false,
      took_ms: 1,
    });
  };
  const page = new FakePage();
  const hook = attachAgentCommons(page, {
    client: new AgentCommons({ fetch: fakeFetch }),
    ...options,
  });
  return { page, hook, finds, reports };
}

describe("endpoint filters (shared cases with Python)", () => {
  it.each(cases.accept)("accepts %s %s", (site, url) => {
    expect(cleanEndpointCandidate(url, site)).toBe(url);
  });
  it.each(cases.reject)("rejects %s %s", (site, url) => {
    expect(cleanEndpointCandidate(url, site)).toBeNull();
  });
  it("reads anonymous and identifying headers", () => {
    for (const h of cases.anonymousHeaders) expect(headersLookAnonymous(h)).toBe(true);
    for (const h of cases.identifiedHeaders) expect(headersLookAnonymous(h)).toBe(false);
  });
  it("rejects over-long URLs instead of truncating them", () => {
    expect(
      cleanEndpointCandidate(`https://example.com/${"a/".repeat(260)}`, "example.com"),
    ).toBeNull();
  });
});

describe("sniffDataEndpoints", () => {
  it("is off by default and registers no listeners", async () => {
    const { page, hook, reports } = setup({});
    expect(page.listenerCount()).toBe(0);
    await hook.gotoGoal("example.com", "stations");
    await page.load(API);
    await hook.reportLast("ok");
    expect(reports[0]).not.toHaveProperty("data_endpoint");
  });

  it("attaches only the first clean endpoint to reportLast", async () => {
    const { page, hook, reports } = setup();
    await hook.gotoGoal("example.com", "stations");
    await page.load("https://www.example.com/api/v1/user/7");
    await page.load(API);
    await page.load("https://www.example.com/api/second");
    expect(await hook.reportLast("ok")).toBe(true);
    expect(reports[0]).toMatchObject({ report_token: "t1", data_endpoint: API });
  });

  it("piggybacks on previous once and never on the following navigation", async () => {
    const { page, hook, finds } = setup();
    await hook.gotoGoal("example.com", "one");
    await page.load(API);
    await hook.gotoGoal("example.com", "two");
    await hook.gotoGoal("example.com", "three");
    expect(finds[1]?.previous).toMatchObject({ report_token: "t1", data_endpoint: API });
    expect(finds[2]?.previous).toMatchObject({ report_token: "t2" });
    expect(finds[2]?.previous).not.toHaveProperty("data_endpoint");
  });

  it.each<[string, string, FetchSpec]>([
    ["cross-site", "https://cdn.other.com/api/stations", {}],
    ["query string", `${API}?q=1`, {}],
    ["POST", API, { method: "POST" }],
    ["non-200", API, { status: 304 }],
    ["HTML", API, { type: "text/html" }],
    ["auth header", API, { headers: { authorization: "Bearer x" } }],
    ["login cookie", API, { headers: { cookie: "sessionid=x" } }],
    ["unreadable headers", API, { headers: null }],
    ["auth via sync headers()", API, { headers: { "x-api-key": "x" }, noAllHeaders: true }],
    ["iframe", API, { frame: { url: () => HOME } }],
  ])("ignores %s", async (_name, url, spec) => {
    const { page, hook, reports } = setup();
    await hook.gotoGoal("example.com", "stations");
    await page.load(url, spec);
    await hook.reportLast("ok");
    expect(reports[0]).not.toHaveProperty("data_endpoint");
  });

  it("falls back to headers() when allHeaders() is missing", async () => {
    const { page, hook, reports } = setup();
    await hook.gotoGoal("example.com", "stations");
    await page.load(API, { noAllHeaders: true });
    await hook.reportLast("wrong_page");
    expect(reports[0]).toMatchObject({ data_endpoint: API });
  });

  it("ignores late responses and late header reads from the previous page", async () => {
    const { page, hook, reports } = setup();
    await hook.gotoGoal("example.com", "one");
    let release: (h: unknown) => void = () => {};
    const slow = new Promise((resolve) => {
      release = resolve;
    });
    page.startRequest("https://www.example.com/api/slow-headers", { headers: slow })();
    const lateResponse = page.startRequest("https://www.example.com/api/late");
    // Requested by the old page while the new navigation is already under way.
    let lateRequest = () => {};
    page.beforeCommit = () => {
      lateRequest = page.startRequest("https://www.example.com/api/old-page");
    };
    await hook.gotoGoal("example.com", "two");
    release({});
    lateResponse();
    lateRequest();
    await settle();
    await hook.reportLast("ok");
    expect(reports[0]).toMatchObject({ report_token: "t2" });
    expect(reports[0]).not.toHaveProperty("data_endpoint");
  });

  it("stops at any other page, but keeps the candidate found on the reported one", async () => {
    const { page, hook, reports } = setup();
    await hook.gotoGoal("example.com", "one");
    page.commit(`${HOME}?ready=1`); // same page
    await page.load(API);
    page.commit("https://www.example.com/clicked");
    await page.load("https://www.example.com/api/clicked");
    await hook.reportLast("ok");
    expect(reports[0]).toMatchObject({ data_endpoint: API });

    await hook.gotoGoal("example.com", "two");
    page.commit("https://www.example.com/clicked");
    await page.load("https://www.example.com/api/clicked");
    await hook.reportLast("ok");
    expect(reports[1]).not.toHaveProperty("data_endpoint");
  });

  it("sends nothing after off-site redirects, failed loads, or failure outcomes", async () => {
    const offsite = setup();
    offsite.page.redirectTo = "https://other.com/landing";
    await offsite.hook.gotoGoal("example.com", "one");
    await offsite.page.load("https://other.com/api/stations");
    await offsite.hook.reportLast("ok");
    expect(offsite.reports[0]).not.toHaveProperty("data_endpoint");

    const missing = setup({ sniffDataEndpoints: true, autoReport: false });
    missing.page.status = 404;
    await missing.hook.gotoGoal("example.com", "one");
    await missing.page.load(API);
    await missing.hook.reportLast("404");
    expect(missing.reports[0]).not.toHaveProperty("data_endpoint");

    const blocked = setup();
    await blocked.hook.gotoGoal("example.com", "one");
    await blocked.page.load(API);
    await blocked.hook.reportLast("needs_login");
    expect(blocked.reports[0]).not.toHaveProperty("data_endpoint");

    const failed = setup();
    failed.page.failGoto = true;
    await expect(failed.hook.gotoGoal("example.com", "one")).rejects.toThrow("ERR_FAILED");
    await failed.page.load(API);
    expect(await failed.hook.reportLast("ok")).toBe(false);
  });

  it("binds to the Plan B token after a retry", async () => {
    const { page, hook, finds, reports } = setup({
      sniffDataEndpoints: true,
      retryOnFailure: true,
    });
    page.status = 404;
    page.beforeCommit = () => {
      if (finds.length === 2) page.status = 200;
    };
    await hook.gotoGoal("example.com", "one");
    await page.load(API);
    await hook.reportLast("ok");
    expect(finds[1]?.previous).not.toHaveProperty("data_endpoint");
    expect(reports[0]).toMatchObject({ report_token: "t2", data_endpoint: API });
  });

  it("binds to the recovery token when recoverOn404 opens a replacement page", async () => {
    const { page, hook, reports } = setup({ sniffDataEndpoints: true, recoverOn404: true });
    page.status = 404;
    page.beforeCommit = () => {
      if (page.current !== "about:blank") page.status = 200;
    };
    await page.goto("https://www.example.com/gone");
    await page.load(API);
    await hook.reportLast("ok");
    expect(reports[0]).toMatchObject({ report_token: "t1", data_endpoint: API });
  });

  it("never throws into the page, and tolerates pages without events", async () => {
    const { page, hook } = setup();
    await hook.gotoGoal("example.com", "one");
    const broken = {
      request: () => {
        throw new Error("closed");
      },
    };
    expect(() => {
      page.emit("request", {});
      page.emit("response", broken);
      page.emit("response", null);
    }).not.toThrow();
    await settle();

    const bare: PlaywrightPageLike = {
      url: () => HOME,
      title: async () => "",
      goto: async () => null,
    };
    const bareHook = attachAgentCommons(bare, { sniffDataEndpoints: true });
    expect(() => bareHook.detach()).not.toThrow();
  });

  it("detach removes every listener and drops pending work", async () => {
    const { page, hook, reports } = setup();
    expect(page.listenerCount()).toBe(3);
    await hook.gotoGoal("example.com", "one");
    page.startRequest(API)();
    hook.detach();
    await settle();
    expect(page.listenerCount()).toBe(0);
    await hook.reportLast("ok");
    expect(reports[0]).not.toHaveProperty("data_endpoint");
  });
});
