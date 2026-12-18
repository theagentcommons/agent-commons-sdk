import { describe, expect, it } from "vitest";
import { AgentCommons } from "../src/index.js";

describe("@theagentcommons/sdk", () => {
  it("sends store_goal: true by default, allows opt-out, and strips query/hash from current_url", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const fakeFetch: typeof fetch = async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          site: "amtrak.com",
          mapped: true,
          way_in: "plain HTTP request works",
          url: "https://www.amtrak.com/tickets/train-status.html",
          ready: true,
          notes: "",
          fallbacks: [],
          report_token: "rt2.abc.def",
          report_url: "https://agent-commons.org/r/rt2.abc.def/ok",
          cached: true,
          took_ms: 12,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const client = new AgentCommons({ fetch: fakeFetch });
    const hit = await client.findPageUrl({
      site: "amtrak.com",
      goal: "train status",
      currentUrl: "https://www.amtrak.com/home?session_token=secret#frag",
    });
    expect(hit.url).toBe("https://www.amtrak.com/tickets/train-status.html");
    expect(sent[0]?.store_goal).toBe(true);
    expect(sent[0]?.current_url).toBe("https://www.amtrak.com/home");

    await client.findPageUrl({
      site: "amtrak.com",
      goal: "train status",
      storeGoal: false,
      previous: {
        report_token: "rt2.prev",
        outcome: "ok",
        final_url: "https://www.amtrak.com/tickets?auth=123#top",
      },
    });
    expect(sent[1]?.store_goal).toBe(false);
    expect((sent[1]?.previous as Record<string, unknown>)?.final_url).toBe(
      "https://www.amtrak.com/tickets",
    );
  });

  it("fails open on tryFindPageUrl and reportOutcome when network fails", async () => {
    const client = new AgentCommons({
      fetch: async () => {
        throw new Error("network down");
      },
    });
    expect(await client.tryFindPageUrl({ site: "amtrak.com", goal: "train status" })).toBeNull();
    const rep = await client.reportOutcome({ reportToken: "rt2.x", outcome: "404" });
    expect(rep).toEqual({ accepted: false, reason: "network down" });
  });

  it("handles non-JSON reportOutcome responses, strips final_url query, and fetches /p/<domain>.md", async () => {
    let sentReportBody: Record<string, unknown> | null = null;
    const client = new AgentCommons({
      fetch: async (url, init) => {
        if (String(url).endsWith("/v1/report")) {
          sentReportBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return new Response("<html>Bad Gateway</html>", { status: 502 });
        }
        if (String(url).endsWith("/p/amtrak.com.md")) {
          return new Response("# amtrak.com\nWay in: plain HTTP request works\n", { status: 200 });
        }
        return new Response("Not found", { status: 404 });
      },
    });

    const rep = await client.reportOutcome({
      reportToken: "rt2.x",
      outcome: "ok",
      finalUrl: "https://www.amtrak.com/tickets/train-status.html?token=abc#sec",
    });
    expect(rep).toEqual({ accepted: false, reason: "HTTP 502" });
    expect(sentReportBody).toMatchObject({
      final_url: "https://www.amtrak.com/tickets/train-status.html",
    });

    const md = await client.getSiteSummary("https://www.amtrak.com/stations");
    expect(md).toContain("# amtrak.com");
    expect(await client.getSiteSummary("missing.example")).toBeNull();
  });

  it("supports optional site, discover(), findBatch(), getSite(), and note on reportOutcome", async () => {
    const seen: Array<{ url: string; body?: Record<string, unknown> }> = [];
    const client = new AgentCommons({
      fetch: async (url, init) => {
        const u = String(url);
        const body = init?.body
          ? (JSON.parse(String(init.body)) as Record<string, unknown>)
          : undefined;
        seen.push({ url: u, body });
        if (u.endsWith("/v1/discover")) {
          return new Response(
            JSON.stringify({
              goal: "apply for Global Entry",
              matches: [
                {
                  site: "cbp.gov",
                  url: "https://www.cbp.gov/travel/trusted-traveler-programs/global-entry",
                  title: "Global Entry",
                  way_in: "plain HTTP request works",
                  data_endpoints: [],
                  score: 1,
                },
              ],
              took_ms: 420,
            }),
            { status: 200 },
          );
        }
        if (u.endsWith("/v1/find/batch")) {
          return new Response(
            JSON.stringify({
              results: [
                {
                  ok: true,
                  result: {
                    site: "amtrak.com",
                    url: "https://www.amtrak.com/track-your-train.html",
                  },
                },
              ],
              took_ms: 25,
            }),
            { status: 200 },
          );
        }
        if (u.endsWith("/v1/site/amtrak.com")) {
          return new Response(
            JSON.stringify({
              site: "amtrak.com",
              mapped: true,
              opted_out: false,
              way_in: "plain HTTP request works",
              access_lanes: { default_lane: "plain_request" },
              agent_files: {
                llms_txt: false,
                mcp_url: null,
                openapi_url: null,
                data_endpoints: [],
              },
              card_count: 100,
              top_pages: [],
              summary_md_url: "https://agent-commons.org/p/amtrak.com.md",
              took_ms: 10,
            }),
            { status: 200 },
          );
        }
        if (u.endsWith("/v1/report")) {
          return new Response(JSON.stringify({ accepted: true }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            site: "cbp.gov",
            mapped: true,
            way_in: "plain HTTP request works",
            url: "https://www.cbp.gov/travel/trusted-traveler-programs/global-entry",
            ready: true,
            notes: "",
            fallbacks: [],
            report_token: "rt2.x",
            report_url: "https://agent-commons.org/r/rt2.x/ok",
            cached: false,
            took_ms: 500,
          }),
          { status: 200 },
        );
      },
    });

    const disc = await client.discover({ goal: "apply for Global Entry", limit: 3 });
    expect(disc.matches[0]?.site).toBe("cbp.gov");

    const autoHit = await client.findPageUrl({ goal: "apply for Global Entry" });
    expect(autoHit.site).toBe("cbp.gov");
    expect(seen.find((s) => s.url.endsWith("/v1/find"))?.body?.site).toBeUndefined();

    const batch = await client.findBatch([{ site: "amtrak.com", goal: "train status" }]);
    expect(batch.results[0]?.ok).toBe(true);

    const pre = await client.getSite("https://www.amtrak.com/home");
    expect(pre?.mapped).toBe(true);

    const rep = await client.reportOutcome({
      reportToken: "rt2.x",
      outcome: "ok",
      note: "Dismiss cookie banner first",
    });
    expect(rep.accepted).toBe(true);
    expect(seen.find((s) => s.url.endsWith("/v1/report"))?.body?.note).toBe(
      "Dismiss cookie banner first",
    );
  });
});
