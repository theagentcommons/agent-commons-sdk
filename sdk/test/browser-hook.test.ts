import { describe, expect, it } from "vitest";
import {
  attachAgentCommons,
  classifyNavigationOutcome,
  type PlaywrightPageLike,
} from "../src/browser-hook.js";
import { AgentCommons } from "../src/index.js";

function makeFakePage(
  responses: Record<string, { status: number | null; title?: string; finalUrl?: string }>,
) {
  let currentUrl = "about:blank";
  let currentTitle = "";
  const visited: string[] = [];

  const page: PlaywrightPageLike = {
    url: () => currentUrl,
    title: async () => currentTitle,
    async goto(url) {
      visited.push(url);
      const spec = responses[url] ?? { status: 200, title: "OK" };
      currentUrl = spec.finalUrl ?? url;
      currentTitle = spec.title ?? "";
      if (spec.status === null) return null;
      const status = spec.status;
      return { status: () => status, url: () => currentUrl };
    },
  };
  return { page, visited };
}

describe("Playwright browser hook (sdk/src/browser-hook.ts)", () => {
  it("classifies 200, 404, 403/challenge, login redirects, and returns null for same-page/5xx", () => {
    expect(
      classifyNavigationOutcome({
        status: 200,
        finalUrl: "https://a.com/ok",
        title: "Train Status",
      }),
    ).toBe("ok");
    expect(classifyNavigationOutcome({ status: 404, finalUrl: "https://a.com/missing" })).toBe(
      "404",
    );
    expect(classifyNavigationOutcome({ status: 403, finalUrl: "https://a.com/wall" })).toBe(
      "blocked",
    );
    expect(
      classifyNavigationOutcome({
        status: 200,
        finalUrl: "https://a.com/page",
        title: "Just a moment...",
      }),
    ).toBe("blocked");
    expect(
      classifyNavigationOutcome({ status: 200, finalUrl: "https://a.com/login?next=/foo" }),
    ).toBe("needs_login");
    expect(
      classifyNavigationOutcome({
        status: 200,
        finalUrl: "https://a.com/login",
        goal: "sign in to my account",
      }),
    ).toBe("ok");
    expect(classifyNavigationOutcome({ status: null, finalUrl: "https://a.com/same#hash" })).toBe(
      null,
    );
    expect(classifyNavigationOutcome({ status: 503, finalUrl: "https://a.com/down" })).toBe(null);
  });

  it("auto-reports clear failures (404) but leaves 200 confirmation to reportLast", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fakeFetch: typeof fetch = async (url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push({ url: String(url), body });
      if (String(url).endsWith("/v1/find")) {
        const goal = String(body.goal ?? "");
        const target = goal.includes("broken")
          ? "https://www.amtrak.com/old-missing-page"
          : "https://www.amtrak.com/tickets/train-status.html";
        return new Response(
          JSON.stringify({
            site: "amtrak.com",
            mapped: true,
            way_in: "plain HTTP request works",
            url: target,
            ready: true,
            notes: "",
            fallbacks: [],
            report_token: goal.includes("broken") ? "rt2.broken" : "rt2.ok",
            report_url: "https://agent-commons.org/r/rt2.ok/ok",
            cached: false,
            took_ms: 15,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ accepted: true, held: body.outcome === "404" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const { page, visited } = makeFakePage({
      "https://www.amtrak.com/tickets/train-status.html": { status: 200, title: "Train Status" },
      "https://www.amtrak.com/old-missing-page": { status: 404, title: "Not Found" },
    });

    const hook = attachAgentCommons(page, {
      client: new AgentCommons({ fetch: fakeFetch }),
      storeGoal: false,
    });

    // 200 OK does NOT burn the report_token automatically, so agent can report wrong_page later.
    const r1 = await hook.gotoGoal("amtrak.com", "check train status");
    expect(r1.outcome).toBe("ok");
    expect(r1.reported).toBe(false);
    expect(visited[0]).toBe("https://www.amtrak.com/tickets/train-status.html");
    expect(calls.filter((c) => c.url.endsWith("/v1/report"))).toHaveLength(0);

    expect(await hook.reportLast("wrong_page")).toBe(true);
    // Token is consumed after accepted reportLast.
    expect(await hook.reportLast("ok")).toBe(false);

    // 404 IS auto-reported immediately.
    const r2 = await hook.gotoGoal("amtrak.com", "broken old route");
    expect(r2.outcome).toBe("404");
    expect(r2.reported).toBe(true);

    const reports = calls.filter((c) => c.url.endsWith("/v1/report"));
    expect(reports).toHaveLength(2);
    expect(reports[0]?.body).toMatchObject({ report_token: "rt2.ok", outcome: "wrong_page" });
    expect(reports[1]?.body).toMatchObject({ report_token: "rt2.broken", outcome: "404" });
  });

  it("treats duplicate server responses as not accepted", async () => {
    const fakeFetch: typeof fetch = async (url) => {
      if (String(url).endsWith("/v1/find")) {
        return new Response(
          JSON.stringify({
            site: "amtrak.com",
            mapped: true,
            way_in: "plain HTTP request works",
            url: "https://www.amtrak.com/tickets/train-status.html",
            ready: true,
            notes: "",
            fallbacks: [],
            report_token: "rt2.dup",
            report_url: "https://agent-commons.org/r/rt2.dup/ok",
            cached: true,
            took_ms: 5,
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ accepted: true, duplicate: true }), { status: 200 });
    };

    const { page } = makeFakePage({
      "https://www.amtrak.com/tickets/train-status.html": { status: 200, title: "Train Status" },
    });
    const hook = attachAgentCommons(page, { client: new AgentCommons({ fetch: fakeFetch }) });
    await hook.gotoGoal("amtrak.com", "check train status");
    expect(await hook.reportLast("wrong_page")).toBe(false);
  });

  it("never opens unfilled {slot} URLs and never reports 404 on template fallback", async () => {
    const reportCalls: unknown[] = [];
    const fakeFetch: typeof fetch = async (url, init) => {
      if (String(url).endsWith("/v1/report")) {
        reportCalls.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ accepted: true }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          site: "amtrak.com",
          mapped: true,
          way_in: "plain HTTP request works",
          url: "https://www.amtrak.com/stations/{code}",
          ready: false,
          notes: "Fill {code}",
          fallbacks: [
            { url: "https://www.amtrak.com/routes/{route}", title: "Template fallback" },
            { url: "https://www.amtrak.com/stations", title: "Stations directory" },
          ],
          report_token: "rt2.template",
          report_url: "https://agent-commons.org/r/rt2.template/ok",
          cached: false,
          took_ms: 9,
        }),
        { status: 200 },
      );
    };

    const { page, visited } = makeFakePage({
      "https://www.amtrak.com/stations": { status: 404, title: "Not Found" },
    });
    const hook = attachAgentCommons(page, { client: new AgentCommons({ fetch: fakeFetch }) });
    const res = await hook.gotoGoal("amtrak.com", "station info");

    expect(visited).toEqual(["https://www.amtrak.com/stations"]);
    expect(res.reported).toBe(false);
    expect(reportCalls).toHaveLength(0);
    // Token was not bound to the fallback page.
    expect(await hook.reportLast("404")).toBe(false);
  });

  it("does not report on null (same-page) or 5xx responses", async () => {
    const reportCalls: unknown[] = [];
    const fakeFetch: typeof fetch = async (url, init) => {
      if (String(url).endsWith("/v1/report")) {
        reportCalls.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ accepted: true }), { status: 200 });
      }
      const body = JSON.parse(String(init?.body)) as { goal: string };
      return new Response(
        JSON.stringify({
          site: "amtrak.com",
          mapped: true,
          way_in: "plain HTTP request works",
          url: body.goal.includes("same")
            ? "https://www.amtrak.com/same"
            : "https://www.amtrak.com/err503",
          ready: true,
          notes: "",
          fallbacks: [],
          report_token: "rt2.inconclusive",
          report_url: "https://agent-commons.org/r/rt2.inconclusive/ok",
          cached: true,
          took_ms: 4,
        }),
        { status: 200 },
      );
    };

    const { page } = makeFakePage({
      "https://www.amtrak.com/same": { status: null },
      "https://www.amtrak.com/err503": { status: 503, title: "Service Unavailable" },
    });
    const hook = attachAgentCommons(page, { client: new AgentCommons({ fetch: fakeFetch }) });

    const rNull = await hook.gotoGoal("amtrak.com", "same page nav");
    expect(rNull.outcome).toBeNull();
    expect(rNull.reported).toBe(false);

    const r503 = await hook.gotoGoal("amtrak.com", "server hiccup");
    expect(r503.outcome).toBeNull();
    expect(r503.reported).toBe(false);

    expect(reportCalls).toHaveLength(0);
  });

  it("recovers on same-site 404 with store_goal: false, rejects cross-site redirects, and guards double-attach", async () => {
    const findBodies: Array<Record<string, unknown>> = [];
    let returnCrossSite = false;
    const fakeFetch: typeof fetch = async (url, init) => {
      if (String(url).endsWith("/v1/find")) {
        findBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            site: "amtrak.com",
            mapped: true,
            way_in: "plain HTTP request works",
            url: returnCrossSite
              ? "https://amtrak.com.evil.example/phish"
              : "https://www.amtrak.com/tickets/train-status.html",
            ready: true,
            notes: "",
            fallbacks: [],
            report_token: "rt2.rec",
            report_url: "https://agent-commons.org/r/rt2.rec/ok",
            cached: true,
            took_ms: 8,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ accepted: true }), { status: 200 });
    };

    const { page, visited } = makeFakePage({
      "https://www.amtrak.com/users/jane-doe-123": { status: 404, title: "404" },
      "https://www.amtrak.com/tickets/train-status.html": { status: 200, title: "Train Status" },
    });

    const hook = attachAgentCommons(page, {
      client: new AgentCommons({ fetch: fakeFetch }),
      recoverOn404: true,
      storeGoal: true,
    });

    // Double-attach guard throws while attached.
    expect(() => attachAgentCommons(page)).toThrow(/already attached/i);

    // Same-site recovery works and forces store_goal: false on path-derived goal.
    const resp = await page.goto("https://www.amtrak.com/users/jane-doe-123");
    expect(resp?.status()).toBe(200);
    expect(visited).toEqual([
      "https://www.amtrak.com/users/jane-doe-123",
      "https://www.amtrak.com/tickets/train-status.html",
    ]);
    expect(findBodies[0]?.store_goal).toBe(false);

    // Cross-site recovery URL is refused.
    returnCrossSite = true;
    const crossResp = await page.goto("https://www.amtrak.com/users/jane-doe-123");
    expect(crossResp?.status()).toBe(404);
    expect(visited).toEqual([
      "https://www.amtrak.com/users/jane-doe-123",
      "https://www.amtrak.com/tickets/train-status.html",
      "https://www.amtrak.com/users/jane-doe-123",
    ]);

    // Detach restores original page.goto and allows re-attaching.
    hook.detach();
    const afterDetach = await page.goto("https://www.amtrak.com/users/jane-doe-123");
    expect(afterDetach?.status()).toBe(404);
    const hook2 = attachAgentCommons(page, { client: new AgentCommons({ fetch: fakeFetch }) });
    hook2.detach();
  });

  it("supports retryOnFailure Plan-B recovery, reportLast notes, and passive ok piggybacking", async () => {
    const findBodies: Array<Record<string, unknown>> = [];
    const reportBodies: Array<Record<string, unknown>> = [];
    const fakeFetch: typeof fetch = async (url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (String(url).endsWith("/v1/report")) {
        reportBodies.push(body);
        return new Response(JSON.stringify({ accepted: true }), { status: 200 });
      }
      findBodies.push(body);
      const prev = body.previous as { outcome?: string } | undefined;
      const target =
        prev?.outcome === "404"
          ? "https://www.amtrak.com/tickets/train-status-v2.html"
          : String(body.goal).includes("status")
            ? "https://www.amtrak.com/old-404"
            : "https://www.amtrak.com/stations";
      return new Response(
        JSON.stringify({
          site: "amtrak.com",
          mapped: true,
          way_in: "plain HTTP request works",
          url: target,
          ready: true,
          notes: "",
          fallbacks: [],
          report_token: prev?.outcome === "404" ? "rt2.planb" : "rt2.first",
          report_url: "https://agent-commons.org/r/rt2.first/ok",
          cached: false,
          took_ms: 12,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const { page, visited } = makeFakePage({
      "https://www.amtrak.com/old-404": { status: 404, title: "Not Found" },
      "https://www.amtrak.com/tickets/train-status-v2.html": { status: 200, title: "Train Status" },
      "https://www.amtrak.com/stations": { status: 200, title: "Stations" },
    });

    const hook = attachAgentCommons(page, {
      client: new AgentCommons({ fetch: fakeFetch }),
      retryOnFailure: true,
    });

    // 1. First URL 404s -> retryOnFailure sends previous=404 to /v1/find and opens Plan B automatically!
    const r1 = await hook.gotoGoal("amtrak.com", "check train status");
    expect(r1.outcome).toBe("ok");
    expect(r1.reported).toBe(true);
    expect(r1.finalUrl).toBe("https://www.amtrak.com/tickets/train-status-v2.html");
    expect(visited).toEqual([
      "https://www.amtrak.com/old-404",
      "https://www.amtrak.com/tickets/train-status-v2.html",
    ]);
    expect(findBodies[1]?.previous).toMatchObject({ report_token: "rt2.first", outcome: "404" });

    // 2. Moving to next goal passively piggybacks "ok" from Plan B without an extra /v1/report call!
    await hook.gotoGoal("amtrak.com", "browse stations");
    expect(findBodies[2]?.previous).toMatchObject({ report_token: "rt2.planb", outcome: "ok" });
    expect(reportBodies).toHaveLength(0);

    // 3. Explicit reportLast forwards optional semantic gotcha note.
    expect(await hook.reportLast("ok", "Dismiss ZIP modal first")).toBe(true);
    expect(reportBodies[0]).toMatchObject({
      report_token: "rt2.first",
      outcome: "ok",
      note: "Dismiss ZIP modal first",
    });
  });
});
