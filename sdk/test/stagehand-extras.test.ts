// Stagehand wrapper additions: getSite / discover / findBatch pass-throughs and opt-in recoverOn404.
import { describe, expect, it } from "vitest";
import { type StagehandLike, type StagehandOptions, withAgentCommons } from "../src/stagehand.js";

const DEAD = "https://www.amtrak.com/old-status";
const FALLBACK = "https://www.amtrak.com/tickets/train-status.html";
const PLAN_B = "https://www.amtrak.com/plan-b";

interface Req {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function makeApi(find: Record<string, unknown> = {}) {
  const requests: Req[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    requests.push({ method: init?.method ?? "GET", path, body });
    if (path === "/v1/report") return json({ accepted: true });
    if (path === "/v1/discover") return json({ goal: body?.goal, matches: [], took_ms: 1 });
    if (path === "/v1/find/batch") return json({ results: [], took_ms: 1 });
    if (path.startsWith("/v1/site/")) return json({ site: "amtrak.com", mapped: true });
    const planB = Boolean(body?.previous);
    return json({
      site: "amtrak.com",
      mapped: true,
      way_in: "plain HTTP request works",
      url: planB ? PLAN_B : DEAD,
      ready: true,
      notes: "",
      fallbacks: [
        { url: "https://www.amtrak.com/trains/{train_number}", title: "Template" },
        { url: "https://tracker.example/amtrak", title: "Off-site" },
        { url: DEAD, title: "Same dead page" },
        { url: FALLBACK, title: "Train Status" },
        { url: "https://www.amtrak.com/home", title: "Home" },
      ],
      report_token: planB ? "rt2.planb" : "rt2.dead",
      report_url: "",
      cached: false,
      took_ms: 5,
      ...find,
    });
  };
  const of = (path: string) => requests.filter((r) => r.path === path);
  return { fetch, requests, finds: () => of("/v1/find"), reports: () => of("/v1/report") };
}

function makePage(specs: Record<string, { status?: number; title?: string }> = {}) {
  let current = "about:blank";
  let title = "";
  const gotos: Array<{ url: string; options: unknown }> = [];
  const page = {
    url: () => current,
    title: async () => title,
    async goto(url: string, options?: unknown) {
      gotos.push({ url, options });
      current = url;
      title = specs[url]?.title ?? "Page";
      const status = specs[url]?.status ?? 200;
      return { status: () => status, url: () => url };
    },
  };
  return { page, gotos };
}

const v3 = (page: ReturnType<typeof makePage>["page"]): StagehandLike => ({
  context: { activePage: () => page },
});

function setup(
  options: StagehandOptions,
  specs: Record<string, { status?: number; title?: string }>,
  find: Record<string, unknown> = {},
) {
  const api = makeApi(find);
  const { page, gotos } = makePage(specs);
  const commons = withAgentCommons(v3(page), { ...options, client: { fetch: api.fetch } });
  return { api, gotos, commons };
}

describe("Stagehand wrapper: getSite, discover, findBatch", () => {
  it("calls the client's real endpoints and opens nothing", async () => {
    const { api, gotos, commons } = setup({}, {});
    expect(await commons.getSite("https://www.Amtrak.com/tickets")).toMatchObject({
      site: "amtrak.com",
      mapped: true,
    });
    expect((await commons.discover("book a train from boston to nyc")).matches).toEqual([]);
    await commons.discover({ goal: "train status", limit: 2 });
    await commons.findBatch([
      { site: "amtrak.com", goal: "train status" },
      { site: "amtrak.com", goal: "baggage policy", storeGoal: false },
    ]);

    expect(api.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      "GET /v1/site/amtrak.com",
      "POST /v1/discover",
      "POST /v1/discover",
      "POST /v1/find/batch",
    ]);
    expect(api.requests[1]?.body).toMatchObject({
      goal: "book a train from boston to nyc",
      agent: "stagehand",
    });
    expect(api.requests[2]?.body).toMatchObject({ goal: "train status", limit: 2 });
    const queries = api.requests[3]?.body?.queries as Array<Record<string, unknown>>;
    expect(queries).toHaveLength(2);
    expect(queries[1]).toMatchObject({ goal: "baggage policy", store_goal: false });
    expect(gotos).toEqual([]);
  });
});

describe("Stagehand wrapper: recoverOn404", () => {
  it("is off by default: a 404 is reported and the page stays", async () => {
    const { api, gotos, commons } = setup({}, { [DEAD]: { status: 404 } });
    const res = await commons.gotoGoal("amtrak.com", "train status");
    expect(res).toMatchObject({ outcome: "404", reported: true, recovered: false, finalUrl: DEAD });
    expect(res.recoveredFrom).toBeUndefined();
    expect(gotos.map((g) => g.url)).toEqual([DEAD]);
    expect(api.reports()).toHaveLength(1);
  });

  it("reports the 404, then opens the first usable fallback once, without a second lookup", async () => {
    const { api, gotos, commons } = setup({ recoverOn404: true }, { [DEAD]: { status: 404 } });
    const res = await commons.gotoGoal("amtrak.com", "train status", { timeout: 7000 });

    expect(res).toMatchObject({
      outcome: "ok",
      reported: true,
      recovered: true,
      recoveredFrom: DEAD,
      finalUrl: FALLBACK,
      suspect: null,
    });
    expect(res.response?.status()).toBe(200);
    // Skipped: the {slot} template, the off-site URL and the dead page itself.
    expect(gotos.map((g) => g.url)).toEqual([DEAD, FALLBACK]);
    expect(gotos[1]?.options).toEqual({ waitUntil: "domcontentloaded", timeoutMs: 7000 });
    expect(api.finds()).toHaveLength(1);
    expect(api.reports()).toHaveLength(1);
    expect(api.reports()[0]?.body).toMatchObject({ report_token: "rt2.dead", outcome: "404" });
    // The fallback has no report token of its own.
    expect(await commons.reportLast("ok")).toBe(false);
    expect(api.reports()).toHaveLength(1);
  });

  it("also recovers from a 410", async () => {
    const { gotos, commons } = setup({ recoverOn404: true }, { [DEAD]: { status: 410 } });
    const res = await commons.gotoGoal("amtrak.com", "train status");
    expect(res.recovered).toBe(true);
    expect(gotos).toHaveLength(2);
  });

  it("makes one attempt only, even when the fallback is dead too", async () => {
    const { api, gotos, commons } = setup(
      { recoverOn404: true },
      { [DEAD]: { status: 404 }, [FALLBACK]: { status: 404 } },
    );
    const res = await commons.gotoGoal("amtrak.com", "train status");
    expect(res).toMatchObject({ outcome: "404", recovered: true, finalUrl: FALLBACK });
    expect(gotos.map((g) => g.url)).toEqual([DEAD, FALLBACK]);
    expect(api.finds()).toHaveLength(1);
    expect(api.reports()).toHaveLength(1);
  });

  it.each([
    { label: "blocked (403)", spec: { status: 403 }, outcome: "blocked" },
    { label: "rate limited (429)", spec: { status: 429 }, outcome: "blocked" },
    { label: "needs_login (401)", spec: { status: 401 }, outcome: "needs_login" },
    {
      label: "a challenge page",
      spec: { status: 200, title: "Just a moment..." },
      outcome: "blocked",
    },
    { label: "a soft 404", spec: { status: 200, title: "Page not found" }, outcome: null },
    { label: "a server error", spec: { status: 500 }, outcome: null },
    { label: "a page that loaded", spec: { status: 200 }, outcome: "ok" },
  ])("never recovers from $label", async ({ spec, outcome }) => {
    const { gotos, commons } = setup({ recoverOn404: true }, { [DEAD]: spec });
    const res = await commons.gotoGoal("amtrak.com", "train status");
    expect(res.outcome).toBe(outcome);
    expect(res.recovered).toBe(false);
    expect(gotos.map((g) => g.url)).toEqual([DEAD]);
  });

  it("stays put when the lookup has no usable fallback", async () => {
    const { gotos, commons } = setup(
      { recoverOn404: true },
      { [DEAD]: { status: 404 } },
      { fallbacks: [{ url: "https://tracker.example/amtrak", title: "Off-site" }] },
    );
    const res = await commons.gotoGoal("amtrak.com", "train status");
    expect(res).toMatchObject({ outcome: "404", recovered: false });
    expect(gotos).toHaveLength(1);
  });

  it("does not recover a 404 on a page the lookup did not choose", async () => {
    // Lookup not ready: the hook opens the first fallback itself; a 404 there is not recovered.
    const { api, gotos, commons } = setup(
      { recoverOn404: true },
      { [FALLBACK]: { status: 404 } },
      {
        ready: false,
        fallbacks: [
          { url: FALLBACK, title: "A" },
          { url: PLAN_B, title: "B" },
        ],
      },
    );
    const res = await commons.gotoGoal("amtrak.com", "train status");
    expect(res).toMatchObject({ outcome: "404", recovered: false, reported: false });
    expect(gotos.map((g) => g.url)).toEqual([FALLBACK]);
    expect(api.reports()).toHaveLength(0);
  });

  it("leaves 404 handling to retryOnFailure when both are on", async () => {
    const { api, gotos, commons } = setup(
      { recoverOn404: true, retryOnFailure: true },
      { [DEAD]: { status: 404 } },
    );
    const res = await commons.gotoGoal("amtrak.com", "train status");
    expect(res).toMatchObject({ outcome: "ok", recovered: false, finalUrl: PLAN_B });
    expect(gotos.map((g) => g.url)).toEqual([DEAD, PLAN_B]);
    expect(api.finds()).toHaveLength(2);
  });

  it("queues the 404 for the next lookup when autoReport is off", async () => {
    const { api, commons } = setup(
      { recoverOn404: true, autoReport: false },
      { [DEAD]: { status: 404 } },
    );
    const res = await commons.gotoGoal("amtrak.com", "train status");
    expect(res).toMatchObject({ recovered: true, reported: false });
    expect(api.reports()).toHaveLength(0);
    await commons.gotoGoal("amtrak.com", "baggage policy");
    expect(api.finds()[1]?.body?.previous).toMatchObject({
      report_token: "rt2.dead",
      outcome: "404",
    });
  });

  it("keeps sniffDataEndpoints out of the options type", () => {
    const options: StagehandOptions = { recoverOn404: true, retryOnFailure: false };
    expect(Object.keys(options)).toEqual(["recoverOn404", "retryOnFailure"]);
    // @ts-expect-error sniffDataEndpoints needs Playwright page events and is not a Stagehand option.
    const bad: StagehandOptions = { sniffDataEndpoints: true };
    expect(bad).toBeDefined();
  });
});
