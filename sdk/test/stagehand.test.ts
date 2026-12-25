import { describe, expect, it } from "vitest";
import { AgentCommons } from "../src/index.js";
import { type StagehandLike, withAgentCommons } from "../src/stagehand.js";

const GOOD = "https://www.amtrak.com/track-your-train.html";
const BROKEN = "https://www.amtrak.com/old-status";
const PLAN_B = "https://www.amtrak.com/tickets/train-status.html";

type Body = Record<string, unknown> & { previous?: Record<string, unknown> };

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

/** Fake API: goals containing "broken" get a dead URL first, then Plan B once it is reported. */
function makeApi(overrides: Record<string, unknown> = {}) {
  const finds: Body[] = [];
  const reports: Body[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body)) as Body;
    if (String(url).endsWith("/v1/report")) {
      reports.push(body);
      return json({ accepted: true });
    }
    finds.push(body);
    const broken = String(body.goal).includes("broken");
    const planB = broken && body.previous?.outcome === "404";
    return json({
      site: "amtrak.com",
      mapped: true,
      way_in: "plain HTTP request works",
      url: planB ? PLAN_B : broken ? BROKEN : GOOD,
      ready: true,
      notes: "Use 3-letter station codes.",
      fallbacks: [],
      report_token: planB ? "rt2.planb" : broken ? "rt2.broken" : "rt2.good",
      report_url: "",
      cached: false,
      took_ms: 5,
      ...overrides,
    });
  };
  return { fetch, finds, reports };
}

interface PageSpec {
  status?: number | null;
  title?: string;
  finalUrl?: string;
}

function makePage(specs: Record<string, PageSpec> = {}, opts: { asyncUrl?: boolean } = {}) {
  let current = "about:blank";
  let title = "";
  const gotos: Array<{ url: string; options: unknown }> = [];
  const page = {
    url: (): string | Promise<string> => (opts.asyncUrl ? Promise.resolve(current) : current),
    title: async () => title,
    async goto(url: string, options?: unknown) {
      gotos.push({ url, options });
      const spec = specs[url] ?? {};
      current = spec.finalUrl ?? url;
      title = spec.title ?? "Page";
      const status = spec.status === undefined ? 200 : spec.status;
      const finalUrl = current;
      return status === null ? null : { status: () => status, url: () => finalUrl };
    },
  };
  return { page, gotos };
}

type FakePage = ReturnType<typeof makePage>["page"];
const v2 = (page: FakePage): StagehandLike => ({ page, context: { pages: () => [page] } });
const v3 = (page: FakePage): StagehandLike => ({ context: { activePage: () => page } });
const v4 = (page: FakePage): StagehandLike => ({
  browser: { context: { activePage: async () => page } },
});

describe("Stagehand wrapper (sdk/src/stagehand.ts)", () => {
  it.each([
    { version: "v2", wrap: v2, asyncUrl: false, timeoutKey: "timeout" },
    { version: "v3", wrap: v3, asyncUrl: false, timeoutKey: "timeoutMs" },
    { version: "v4", wrap: v4, asyncUrl: true, timeoutKey: "timeout" },
  ])("opens the looked-up URL on a $version page and surfaces way_in + notes", async (c) => {
    const api = makeApi();
    const { page, gotos } = makePage({}, { asyncUrl: c.asyncUrl });
    const stagehand = c.wrap(page);
    const commons = withAgentCommons(stagehand, { client: { fetch: api.fetch } });

    const res = await commons.gotoGoal("amtrak.com", "train status", { timeout: 9000 });

    expect(commons.stagehand).toBe(stagehand);
    expect(gotos).toEqual([
      { url: GOOD, options: { waitUntil: "domcontentloaded", [c.timeoutKey]: 9000 } },
    ]);
    expect(res).toMatchObject({
      outcome: "ok",
      finalUrl: GOOD,
      reported: false,
      wayIn: "plain HTTP request works",
      notes: "Use 3-letter station codes.",
    });
    expect(api.finds[0]).toMatchObject({
      site: "amtrak.com",
      goal: "train status",
      agent: "stagehand",
      rig: "browser",
      store_goal: true,
    });
    // about:blank is not a real page, so it is never sent.
    expect(api.finds[0]).not.toHaveProperty("current_url");

    await commons.gotoGoal("amtrak.com", "routes");
    expect(api.finds[1]?.current_url).toBe(GOOD);
    // No timeout given: neither key is sent.
    expect(gotos[1]?.options).toEqual({ waitUntil: "domcontentloaded" });
  });

  it("piggybacks ok on the next lookup without a separate report call", async () => {
    const api = makeApi();
    const commons = withAgentCommons(v4(makePage().page), { client: { fetch: api.fetch } });
    await commons.gotoGoal("amtrak.com", "train status");
    expect(api.finds[0]).not.toHaveProperty("previous");
    await commons.gotoGoal("amtrak.com", "routes");
    expect(api.finds[1]?.previous).toEqual({
      report_token: "rt2.good",
      outcome: "ok",
      final_url: GOOD,
    });
    expect(api.reports).toEqual([]);
  });

  it("lets reportLast override the piggybacked ok, once", async () => {
    const api = makeApi();
    const commons = withAgentCommons(v3(makePage().page), { client: { fetch: api.fetch } });
    await commons.gotoGoal("amtrak.com", "train status");
    expect(await commons.reportLast("wrong_page", "Shows routes, not status")).toBe(true);
    expect(await commons.reportLast("ok")).toBe(false);
    expect(api.reports).toHaveLength(1);
    expect(api.reports[0]).toMatchObject({
      report_token: "rt2.good",
      outcome: "wrong_page",
      note: "Shows routes, not status",
    });
    await commons.gotoGoal("amtrak.com", "routes");
    expect(api.finds[1]).not.toHaveProperty("previous");
  });

  it.each([
    { name: "404", spec: { status: 404 }, outcome: "404" },
    { name: "403", spec: { status: 403 }, outcome: "blocked" },
    {
      name: "challenge title",
      spec: { status: 200, title: "Just a moment..." },
      outcome: "blocked",
    },
    {
      name: "login redirect",
      spec: { status: 200, finalUrl: "https://www.amtrak.com/login" },
      outcome: "needs_login",
    },
  ])("auto-reports $name as $outcome", async ({ spec, outcome }) => {
    const api = makeApi();
    const { page } = makePage({ [GOOD]: spec }, { asyncUrl: true });
    const commons = withAgentCommons(v4(page), { client: { fetch: api.fetch } });
    const res = await commons.gotoGoal("amtrak.com", "train status");
    expect(res).toMatchObject({ outcome, reported: true });
    expect(api.reports).toHaveLength(1);
    expect(api.reports[0]).toMatchObject({ report_token: "rt2.good", outcome, rig: "browser" });
  });

  it("does not report 5xx or a missing response", async () => {
    for (const status of [503, null]) {
      const api = makeApi();
      const { page } = makePage({ [GOOD]: { status } });
      const commons = withAgentCommons(v3(page), { client: { fetch: api.fetch } });
      const res = await commons.gotoGoal("amtrak.com", "train status");
      expect(res).toMatchObject({ outcome: null, reported: false });
      expect(api.reports).toEqual([]);
    }
  });

  it("retryOnFailure reports the dead URL and opens Plan B in one lookup", async () => {
    const api = makeApi();
    const { page, gotos } = makePage({ [BROKEN]: { status: 404 } }, { asyncUrl: true });
    const commons = withAgentCommons(v4(page), {
      client: { fetch: api.fetch },
      retryOnFailure: true,
    });
    const res = await commons.gotoGoal("amtrak.com", "broken status", { timeout: 4000 });
    expect(gotos.map((g) => g.url)).toEqual([BROKEN, PLAN_B]);
    expect(gotos[1]?.options).toEqual({ waitUntil: "domcontentloaded", timeout: 4000 });
    expect(res).toMatchObject({ outcome: "ok", finalUrl: PLAN_B, reported: true });
    expect(api.finds[1]?.previous).toMatchObject({ report_token: "rt2.broken", outcome: "404" });
    expect(api.reports).toEqual([]);

    // Plan B's own success is piggybacked on the next lookup.
    await commons.gotoGoal("amtrak.com", "routes");
    expect(api.finds[2]?.previous).toMatchObject({ report_token: "rt2.planb", outcome: "ok" });
  });

  it("without retryOnFailure stays on the failed page", async () => {
    const api = makeApi();
    const { page, gotos } = makePage({ [BROKEN]: { status: 404 } });
    const commons = withAgentCommons(v2(page), { client: { fetch: api.fetch } });
    const res = await commons.gotoGoal("amtrak.com", "broken status");
    expect(gotos).toHaveLength(1);
    expect(res).toMatchObject({ outcome: "404", reported: true });
  });

  it("follows Stagehand's active page when it changes", async () => {
    const api = makeApi();
    const first = makePage();
    const popup = makePage();
    let active = first.page;
    const commons = withAgentCommons(
      { browser: { context: { activePage: async () => active } } },
      { client: { fetch: api.fetch } },
    );
    await commons.gotoGoal("amtrak.com", "train status");
    active = popup.page;
    await commons.gotoGoal("amtrak.com", "routes");
    expect(first.gotos).toHaveLength(1);
    expect(popup.gotos).toHaveLength(1);
  });

  it("fails open to fallbackUrl, then the home page, when the lookup is down", async () => {
    const { page, gotos } = makePage();
    const down: typeof globalThis.fetch = async () => {
      throw new Error("offline");
    };
    const commons = withAgentCommons(v4(page), { client: { fetch: down } });
    const res = await commons.gotoGoal("amtrak.com", "train status", {
      fallbackUrl: "https://www.amtrak.com/help",
    });
    expect(res).toMatchObject({ find: null, wayIn: "", notes: "", reported: false });
    await commons.gotoGoal("amtrak.com", "train status");
    expect(gotos.map((g) => g.url)).toEqual(["https://www.amtrak.com/help", "https://amtrak.com"]);
  });

  it("never opens or reports a URL with unfilled slots", async () => {
    const api = makeApi({ url: "https://www.amtrak.com/stations/{code}", ready: false });
    const { page, gotos } = makePage({ "https://amtrak.com": { status: 404 } });
    const commons = withAgentCommons(v3(page), { client: { fetch: api.fetch } });
    const res = await commons.gotoGoal("amtrak.com", "station info");
    expect(gotos.map((g) => g.url)).toEqual(["https://amtrak.com"]);
    expect(res.reported).toBe(false);
    expect(api.reports).toEqual([]);
  });

  it("still navigates when reading the current URL fails", async () => {
    const api = makeApi();
    const { page } = makePage();
    page.url = () => Promise.reject(new Error("target closed"));
    const commons = withAgentCommons(v4(page), { client: { fetch: api.fetch } });
    const res = await commons.gotoGoal("amtrak.com", "train status");
    expect(res).toMatchObject({ outcome: "ok", finalUrl: GOOD });
  });

  it("uses a caller-supplied client and honors storeGoal: false", async () => {
    const api = makeApi();
    const client = new AgentCommons({ fetch: api.fetch, agent: "my-bot" });
    const commons = withAgentCommons(v4(makePage().page), { client, storeGoal: false });
    expect(commons.client).toBe(client);
    await commons.gotoGoal("amtrak.com", "train status");
    expect(api.finds[0]).toMatchObject({ agent: "my-bot", store_goal: false });
  });

  it("explains what to do when no page is open, before any lookup", async () => {
    const api = makeApi();
    for (const stagehand of [
      { context: null },
      { browser: { context: { activePage: async () => undefined } } },
    ]) {
      const commons = withAgentCommons(stagehand, { client: { fetch: api.fetch } });
      await expect(commons.gotoGoal("amtrak.com", "train status")).rejects.toThrow(
        /no open Stagehand page/,
      );
    }
    expect(api.finds).toEqual([]);
  });
});
