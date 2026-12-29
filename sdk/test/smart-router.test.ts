import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AgentCommons, type FindResult } from "../src/index.js";
import {
  type BrowseRequest,
  planRoute,
  ROUTER_USER_AGENT,
  routeFor,
  smartFetchOrBrowse,
} from "../src/smart-router.js";

interface RouterCase {
  name: string;
  find: Record<string, unknown>;
  access: Record<string, unknown> | null;
  options: { can_call_mcp?: boolean };
  expect: {
    rule: string;
    plan: string;
    url: string | null;
    fallback: string | null;
    confident: boolean;
  };
}

const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/smart-router-cases.json", import.meta.url), "utf8"),
) as {
  base_find: Record<string, unknown>;
  base_access: Record<string, unknown>;
  cases: RouterCase[];
};

function findFrom(find: Record<string, unknown> = {}, access?: Record<string, unknown> | null) {
  const out: Record<string, unknown> = { ...fixture.base_find, ...find };
  if (access !== null) out.access = { ...fixture.base_access, ...(access ?? {}) };
  return out as unknown as FindResult;
}

const PAGE = "https://www.shop.example/help/returns";

interface Call {
  url: string;
  init: RequestInit;
}

/** Fake target site: answers from a table of URL -> response factory, and records every request. */
function makeSite(routes: Record<string, () => Response | Promise<Response>>) {
  const calls: Call[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    const route = routes[url];
    if (!route) throw new Error(`unexpected request to ${url}`);
    return route();
  };
  return { fetch, calls };
}

/** Fake Agent Commons API for the client: records report bodies. */
function makeApi(find?: FindResult) {
  const requests: Array<{
    url: string;
    headers: Record<string, string>;
    body: Record<string, unknown>;
  }> = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    requests.push({
      url: String(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: JSON.parse(String(init?.body ?? "null")),
    });
    const body = String(input).endsWith("/v1/find") ? find : { accepted: true };
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const client = new AgentCommons({ apiKey: "ac_secret_key", fetch });
  return { client, requests, reports: () => requests.filter((r) => r.url.endsWith("/v1/report")) };
}

const sentHeaders = (call: Call | undefined): Record<string, string> =>
  (call?.init.headers ?? {}) as Record<string, string>;
const html = (body: string, status = 200, headers: Record<string, string> = {}) =>
  new Response(body, { status, headers: { "content-type": "text/html", ...headers } });
const redirect = (location: string, status = 302) =>
  new Response(null, { status, headers: { location } });

describe("planRoute decision table (shared fixture)", () => {
  it("has a case for every rule", () => {
    const rules = new Set(fixture.cases.map((c) => c.expect.rule));
    expect([...rules].sort()).toEqual(
      [
        "gated_human",
        "gated_json",
        "gated_mcp",
        "lane_browser",
        "lane_headless",
        "no_url_human",
        "no_url_json",
        "no_url_mcp",
        "plain_html",
        "plain_json",
        "unknown_html",
        "unknown_json",
        "weak_browser",
        "weak_headless",
      ].sort(),
    );
  });

  for (const c of fixture.cases) {
    it(c.name, () => {
      const plan = planRoute(findFrom(c.find, c.access), { canCallMcp: c.options.can_call_mcp });
      expect({
        rule: plan.rule,
        plan: plan.plan,
        url: plan.url,
        fallback: plan.fallback,
        confident: plan.confident,
      }).toEqual(c.expect);
    });
  }

  it("never targets the page URL on a gated lane, whatever else is in the answer", () => {
    for (const lane of ["bot_blocked", "needs_login", "geo_locked"]) {
      for (const match_quality of [
        "exact",
        "hub",
        "home_fallback",
        "search_fallback",
        "unmapped",
      ]) {
        const plan = planRoute(findFrom({ match_quality }, { lane }));
        expect(plan.plan).toBe("hand_to_human");
        expect(plan.url).toBeNull();
        expect(plan.fallback).toBeNull();
      }
    }
  });

  it("lists what the site publishes as alternatives", () => {
    const plan = planRoute(
      findFrom(
        {},
        {
          lane: "headless",
          mcp_url: "https://shop.example/mcp",
          openapi_url: "https://shop.example/openapi.json",
          data_endpoints: [
            { url: "https://shop.example/products.json", kind: "json", description: "" },
            { url: "https://elsewhere.example/x.json", kind: "json", description: "" },
          ],
        },
      ),
    );
    expect(plan.alternatives).toEqual({
      mcpUrl: "https://shop.example/mcp",
      jsonEndpoints: ["https://shop.example/products.json"],
      openapiUrl: "https://shop.example/openapi.json",
    });
  });
});

describe("execute(): direct fetch", () => {
  it("sends one GET with only an honest User-Agent and Accept, and never the API key", async () => {
    const site = makeSite({ [PAGE]: () => html("<title>Returns</title><p>30 days</p>") });
    const api = makeApi();
    const route = routeFor(findFrom({}, { lane: "plain_request" }), { client: api.client });
    const run = await route.execute({ fetch: site.fetch });

    expect(run).toMatchObject({
      status: "fetched",
      plan: "fetch_html",
      url: PAGE,
      finalUrl: PAGE,
      httpStatus: 200,
      truncated: false,
      reported: false,
    });
    expect(run.body).toContain("30 days");
    expect(site.calls).toHaveLength(1);
    const init = site.calls[0]?.init;
    expect(init?.method).toBe("GET");
    expect(init?.redirect).toBe("manual");
    expect(init?.credentials).toBe("omit");
    expect(init?.referrerPolicy).toBe("no-referrer");
    expect(init?.body).toBeUndefined();
    expect(init?.headers).toEqual({
      "user-agent": ROUTER_USER_AGENT,
      accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
    });
    expect(JSON.stringify(site.calls)).not.toContain("ac_secret_key");
    expect(ROUTER_USER_AGENT).toMatch(/^agent-commons-sdk-js\//);
    expect(ROUTER_USER_AGENT).not.toMatch(/mozilla|chrome|safari/i);
    // A page that loaded is never reported as "ok" automatically.
    expect(api.requests).toHaveLength(0);
  });

  it("parses JSON for fetch_json and asks for JSON", async () => {
    const url = "https://www.shop.example/collections/all.json";
    const site = makeSite({
      [url]: () =>
        new Response('{"items":[1,2]}', { headers: { "content-type": "application/json" } }),
    });
    const run = await routeFor(findFrom({ url }, { lane: "plain_request" })).execute({
      fetch: site.fetch,
    });
    expect(run.status).toBe("fetched");
    expect(run.json).toEqual({ items: [1, 2] });
    expect(sentHeaders(site.calls[0]).accept).toBe("application/json");
  });

  it("rejects a browser-looking User-Agent and sends an honest custom one", async () => {
    const site = makeSite({ [PAGE]: () => html("ok") });
    const route = routeFor(findFrom({}, { lane: "plain_request" }));
    await expect(
      route.execute({
        fetch: site.fetch,
        userAgent: "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/131 Safari/537.36",
      }),
    ).rejects.toThrow(/browser User-Agent/);
    expect(site.calls).toHaveLength(0);
    await route.execute({ fetch: site.fetch, userAgent: "acme-research-agent/1.2" });
    expect(sentHeaders(site.calls[0])["user-agent"]).toBe("acme-research-agent/1.2");
  });

  for (const [label, response, status, outcome] of [
    ["403", () => html("Forbidden", 403), "blocked", "blocked"],
    ["429", () => html("Slow down", 429), "blocked", "blocked"],
    ["401", () => html("Sign in", 401), "needs_login", "needs_login"],
    ["a challenge page", () => html("<title>Just a moment...</title>"), "blocked", "blocked"],
    [
      "a cf-mitigated response",
      () => html("", 503, { "cf-mitigated": "challenge" }),
      "blocked",
      "blocked",
    ],
  ] as const) {
    it(`stops on ${label}: no retry, no browser, reported once as ${outcome}`, async () => {
      const site = makeSite({ [PAGE]: response });
      const api = makeApi();
      const browsed: BrowseRequest[] = [];
      // Unknown lane has a headless fallback; a refusal must not use it.
      const route = routeFor(findFrom({}, { lane: "unknown" }), { client: api.client });
      expect(route.fallback).toBe("open_headless");
      const run = await route.execute({
        fetch: site.fetch,
        browseFn: (req) => {
          browsed.push(req);
        },
      });
      expect(run.status).toBe(status);
      expect(run.body).toBeNull();
      expect(run.reported).toBe(true);
      expect(site.calls).toHaveLength(1);
      expect(browsed).toHaveLength(0);
      expect(api.reports()).toHaveLength(1);
      expect(api.reports()[0]?.body).toMatchObject({
        report_token: "rt2.fixture",
        outcome,
        rig: "plain",
        final_url: PAGE,
      });
    });
  }

  it("reports a 404 and does not fall back to a browser", async () => {
    const site = makeSite({ [PAGE]: () => html("gone", 404) });
    const api = makeApi();
    let browsed = 0;
    const run = await routeFor(findFrom({}, { lane: "unknown" }), { client: api.client }).execute({
      fetch: site.fetch,
      browseFn: () => {
        browsed += 1;
      },
    });
    expect(run.status).toBe("not_found");
    expect(browsed).toBe(0);
    expect(api.reports()[0]?.body).toMatchObject({ outcome: "404" });
  });

  it("does not report when autoReport is false", async () => {
    const site = makeSite({ [PAGE]: () => html("Forbidden", 403) });
    const api = makeApi();
    const run = await routeFor(findFrom({}, { lane: "plain_request" }), {
      client: api.client,
      autoReport: false,
    }).execute({ fetch: site.fetch });
    expect(run).toMatchObject({ status: "blocked", reported: false });
    expect(api.requests).toHaveLength(0);
  });

  it("uses the headless fallback only for an unverified lane and a non-refusal failure", async () => {
    const boom = makeSite({ [PAGE]: () => html("oops", 500) });
    const seen: BrowseRequest[] = [];
    const browseFn = (req: BrowseRequest) => {
      seen.push(req);
      return "opened";
    };
    const unknown = await routeFor(findFrom({}, { lane: "unknown" })).execute({
      fetch: boom.fetch,
      browseFn,
    });
    expect(unknown).toMatchObject({ status: "browsed", plan: "open_headless", browse: "opened" });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ url: PAGE, mode: "headless" });

    // Verified plain lane: a 500 is just a failure; the lane does not call for a browser.
    const plain = await routeFor(findFrom({}, { lane: "plain_request" })).execute({
      fetch: boom.fetch,
      browseFn,
    });
    expect(plain).toMatchObject({ status: "failed", plan: "fetch_html", httpStatus: 500 });
    expect(seen).toHaveLength(1);
  });

  it("turns network errors and timeouts into results, never exceptions", async () => {
    const down: typeof globalThis.fetch = async () => {
      throw new TypeError("fetch failed");
    };
    const slow: typeof globalThis.fetch = async () => {
      throw new DOMException("timed out", "TimeoutError");
    };
    const route = routeFor(findFrom({}, { lane: "plain_request" }));
    expect(await route.execute({ fetch: down })).toMatchObject({
      status: "failed",
      reason: "The request failed before a response arrived.",
    });
    expect(await route.execute({ fetch: slow })).toMatchObject({
      status: "failed",
      reason: "The request timed out.",
    });
  });

  it("follows same-site redirects and re-checks the host on every hop", async () => {
    const moved = "https://help.shop.example/returns";
    const site = makeSite({
      [PAGE]: () => redirect("//help.shop.example/returns"),
      [moved]: () => html("<p>moved here</p>"),
    });
    const run = await routeFor(findFrom({}, { lane: "plain_request" })).execute({
      fetch: site.fetch,
    });
    expect(run).toMatchObject({ status: "fetched", finalUrl: moved });
    expect(site.calls.map((c) => c.url)).toEqual([PAGE, moved]);
  });

  it("refuses a redirect that leaves the site, without requesting it", async () => {
    for (const target of [
      "https://login.other.example/sso?next=1",
      "https://shop.example.evil.example/",
      "https://notshop.example/",
      "http://www.shop.example/help/returns",
      "https://user:pw@www.shop.example/x",
    ]) {
      const site = makeSite({ [PAGE]: () => redirect(target) });
      const api = makeApi();
      let browsed = 0;
      const run = await routeFor(findFrom({}, { lane: "unknown" }), { client: api.client }).execute(
        {
          fetch: site.fetch,
          browseFn: () => {
            browsed += 1;
          },
        },
      );
      expect(run.status, target).toBe("failed");
      expect(run.reason, target).toMatch(/^Refused/);
      expect(site.calls.map((c) => c.url)).toEqual([PAGE]);
      expect(browsed).toBe(0);
      expect(api.requests).toHaveLength(0);
    }
  });

  it("caps redirects", async () => {
    const hops = [0, 1, 2, 3, 4].map((i) => `https://www.shop.example/hop/${i}`);
    const routes: Record<string, () => Response> = { [PAGE]: () => redirect(hops[0] as string) };
    hops.forEach((hop, i) => {
      routes[hop] = () => redirect(hops[i + 1] ?? PAGE);
    });
    const site = makeSite(routes);
    const run = await routeFor(findFrom({}, { lane: "plain_request" })).execute({
      fetch: site.fetch,
    });
    expect(run).toMatchObject({ status: "failed", reason: "Refused: too many redirects." });
    expect(site.calls).toHaveLength(4); // the first request + 3 redirects
    const one = await routeFor(findFrom({}, { lane: "plain_request" })).execute({
      fetch: makeSite(routes).fetch,
      maxRedirects: 0,
    });
    expect(one.status).toBe("failed");
  });

  it("bounds the response size", async () => {
    const site = makeSite({ [PAGE]: () => html("x".repeat(5000)) });
    const run = await routeFor(findFrom({}, { lane: "plain_request" })).execute({
      fetch: site.fetch,
      maxBytes: 1000,
    });
    expect(run.status).toBe("fetched");
    expect(run.truncated).toBe(true);
    expect(run.body).toHaveLength(1000);

    const jsonUrl = "https://www.shop.example/big.json";
    const big = makeSite({ [jsonUrl]: () => new Response(`[${"1,".repeat(3000)}1]`) });
    const cut = await routeFor(findFrom({ url: jsonUrl }, { lane: "plain_request" })).execute({
      fetch: big.fetch,
      maxBytes: 100,
    });
    expect(cut).toMatchObject({ status: "failed", reason: "JSON response exceeded maxBytes." });
  });
});

describe("execute(): plans that do not fetch the page", () => {
  const neverFetch: typeof globalThis.fetch = async (input) => {
    throw new Error(`must not request ${String(input)}`);
  };

  it("hand_to_human and call_mcp make no request and never call browseFn", async () => {
    let browsed = 0;
    const browseFn = () => {
      browsed += 1;
    };
    for (const lane of ["bot_blocked", "needs_login", "geo_locked"]) {
      const human = await routeFor(findFrom({}, { lane })).execute({ fetch: neverFetch, browseFn });
      expect(human).toMatchObject({ status: "not_run", plan: "hand_to_human", url: null });
      const mcp = await routeFor(
        findFrom({}, { lane, mcp_url: "https://shop.example/mcp" }),
      ).execute({ fetch: neverFetch, browseFn });
      expect(mcp).toMatchObject({
        status: "not_run",
        plan: "call_mcp",
        url: "https://shop.example/mcp",
      });
    }
    expect(browsed).toBe(0);
  });

  it("on a blocked lane fetches only the site's published endpoint, and stops if that is refused", async () => {
    const endpoint = "https://shop.example/products.json";
    const access = {
      lane: "bot_blocked",
      data_endpoints: [{ url: endpoint, kind: "json", description: "Products" }],
    };
    const ok = makeSite({ [endpoint]: () => new Response('{"products":[]}') });
    const run = await routeFor(findFrom({}, access)).execute({ fetch: ok.fetch });
    expect(run).toMatchObject({ status: "fetched", plan: "fetch_json", url: endpoint });
    expect(ok.calls.map((c) => c.url)).toEqual([endpoint]);

    const refused = makeSite({ [endpoint]: () => html("no", 403) });
    const api = makeApi();
    let browsed = 0;
    const stopped = await routeFor(findFrom({}, access), { client: api.client }).execute({
      fetch: refused.fetch,
      browseFn: () => {
        browsed += 1;
      },
    });
    expect(stopped.status).toBe("blocked");
    expect(refused.calls).toHaveLength(1);
    expect(browsed).toBe(0);
    // The page's report token is not used for a site-level endpoint.
    expect(api.requests).toHaveLength(0);
  });

  it("delegates browser plans to browseFn, and does nothing without one", async () => {
    const seen: BrowseRequest[] = [];
    const route = routeFor(findFrom({}, { lane: "browser" }));
    const run = await route.execute({
      fetch: neverFetch,
      browseFn: async (req) => {
        seen.push(req);
        return { title: "Returns" };
      },
    });
    expect(run).toMatchObject({
      status: "browsed",
      plan: "open_browser",
      browse: { title: "Returns" },
    });
    expect(seen[0]).toMatchObject({ url: PAGE, mode: "browser" });
    expect(seen[0]?.plan.rule).toBe("lane_browser");

    const none = await routeFor(findFrom({}, { lane: "headless" })).execute({ fetch: neverFetch });
    expect(none).toMatchObject({ status: "not_run", plan: "open_headless", url: PAGE });

    const threw = await route.execute({
      browseFn: () => {
        throw new Error("browser crashed");
      },
    });
    expect(threw).toMatchObject({ status: "failed", reason: "browseFn threw: browser crashed" });
  });
});

describe("smartFetchOrBrowse", () => {
  it("looks the goal up with the client and plans from the answer", async () => {
    const api = makeApi(findFrom({}, { lane: "headless" }));
    const route = await smartFetchOrBrowse({
      site: "shop.example",
      goal: "return policy",
      client: api.client,
      findOptions: { rig: "plain", storeGoal: false },
    });
    expect(route.plan).toBe("open_headless");
    expect(route.find.site).toBe("shop.example");
    expect(api.requests[0]?.body).toMatchObject({
      site: "shop.example",
      goal: "return policy",
      rig: "plain",
      store_goal: false,
    });
  });

  it("accepts an existing answer without any request, and needs a goal otherwise", async () => {
    const api = makeApi();
    const route = await smartFetchOrBrowse({ find: findFrom(), client: api.client });
    expect(route.plan).toBe("fetch_html");
    expect(api.requests).toHaveLength(0);
    await expect(smartFetchOrBrowse({ site: "shop.example" })).rejects.toThrow(/find.*goal/);
  });

  it("report() sends the caller's verdict with the rig that was used", async () => {
    const api = makeApi();
    const site = makeSite({ [PAGE]: () => html("<p>ok</p>") });
    const route = await smartFetchOrBrowse({ find: findFrom(), client: api.client });
    await route.execute({ fetch: site.fetch });
    expect(await route.report("ok")).toBe(true);
    expect(api.reports()[0]?.body).toMatchObject({ outcome: "ok", rig: "plain", final_url: PAGE });
  });
});
