import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AgentCommons, sanitizeReportUrl } from "../src/index.js";

interface ReportUrlVector {
  note: string;
  input: string;
  expected: string | null;
}
const REPORT_URL_VECTORS = (
  JSON.parse(
    readFileSync(new URL("./fixtures/report-url-vectors.json", import.meta.url), "utf8"),
  ) as { vectors: ReportUrlVector[] }
).vectors;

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
    // final_url keeps the parameter name for the route learner, never the value.
    expect((sent[1]?.previous as Record<string, unknown>)?.final_url).toBe(
      "https://www.amtrak.com/tickets?auth=_",
    );
    expect(JSON.stringify(sent[1])).not.toContain("123");
  });

  it("sanitizeReportUrl matches every shared test vector (same file as the Python SDK)", () => {
    expect(REPORT_URL_VECTORS.length).toBeGreaterThan(40);
    for (const v of REPORT_URL_VECTORS) {
      expect(sanitizeReportUrl(v.input) ?? null, v.note).toBe(v.expected);
    }
    expect(sanitizeReportUrl(undefined)).toBeUndefined();
    expect(sanitizeReportUrl(null)).toBeUndefined();
    expect(sanitizeReportUrl(42 as unknown as string)).toBeUndefined();
  });

  it("sanitizeReportUrl output never contains a query value, credentials or a fragment", () => {
    for (const v of REPORT_URL_VECTORS) {
      const out = sanitizeReportUrl(v.input);
      if (out === undefined) continue;
      // Running it again changes nothing, and every parameter is exactly `name=_`.
      expect(sanitizeReportUrl(out), v.note).toBe(out);
      expect(out, v.note).not.toMatch(/[@#\s]/);
      const query = out.split("?")[1];
      for (const pair of query ? query.split("&") : []) {
        expect(pair, v.note).toMatch(/^[A-Za-z][A-Za-z0-9_.-]{0,30}(?:\[\])?=_$/);
      }
    }
  });

  it("sends sanitized final_url on reports and piggybacked previous outcomes, and omits an unusable one", async () => {
    const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
    const client = new AgentCommons({
      fetch: async (url, init) => {
        sent.push({ url: String(url), body: JSON.parse(String(init?.body)) });
        return new Response(JSON.stringify({ accepted: true, results: [] }), { status: 200 });
      },
    });
    const dirty =
      "https://jane:pw@www.amtrak.com/schedules?month=2026-01&sort=price&jane%40example.com=1&sid=9f8e7d6c5b4a39281706f5e4d3c2b1a0#top";
    const clean = "https://www.amtrak.com/schedules?month=_&sid=_&sort=_";

    await client.reportOutcome({ reportToken: "rt2.a", outcome: "ok", finalUrl: dirty });
    await client.findBatch([
      {
        site: "amtrak.com",
        goal: "schedules",
        previous: { report_token: "rt2.b", outcome: "ok", final_url: dirty },
      },
    ]);
    await client.reportOutcome({ reportToken: "rt2.c", outcome: "ok", finalUrl: "not a url" });

    expect(sent[0]?.body.final_url).toBe(clean);
    const batch = sent[1]?.body.queries as Array<{ previous: Record<string, unknown> }>;
    expect(batch[0]?.previous.final_url).toBe(clean);
    expect(sent[2]?.body).not.toHaveProperty("final_url");
    const wire = JSON.stringify(sent);
    for (const leaked of ["2026-01", "price", "jane", "9f8e7d6c", "pw@", "top"]) {
      expect(wire).not.toContain(leaked);
    }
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
      final_url: "https://www.amtrak.com/tickets/train-status.html?token=_",
    });
    expect(JSON.stringify(sentReportBody)).not.toContain("abc");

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

  it("parses rig_rates on getSite() and tolerates missing rig_rates", async () => {
    const client = new AgentCommons({
      fetch: async (url) => {
        if (String(url).endsWith("/v1/site/amtrak.com")) {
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
              rig_rates: {
                plain: { observations: 12, ok: 11, blocked: 0, ok_rate: 0.917 },
                headless: { observations: 5, ok: 3, blocked: 2, ok_rate: 0.6 },
              },
              took_ms: 8,
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            site: "legacy.example",
            mapped: true,
            opted_out: false,
            way_in: "unknown",
            access_lanes: {},
            agent_files: {
              llms_txt: false,
              mcp_url: null,
              openapi_url: null,
              data_endpoints: [],
            },
            card_count: 1,
            top_pages: [],
            summary_md_url: null,
            took_ms: 4,
          }),
          { status: 200 },
        );
      },
    });

    const withRates = await client.getSite("amtrak.com");
    expect(withRates?.rig_rates?.plain).toEqual({
      observations: 12,
      ok: 11,
      blocked: 0,
      ok_rate: 0.917,
    });
    expect(withRates?.rig_rates?.headless?.blocked).toBe(2);
    expect(withRates?.rig_rates?.browser).toBeUndefined();

    const withoutRates = await client.getSite("legacy.example");
    expect(withoutRates?.rig_rates).toBeUndefined();
  });

  it("throws structured AgentCommonsError and returns structured isError results in stdio MCP bridge", async () => {
    const { AgentCommonsError } = await import("../src/index.js");
    const { createStdioMcpServer } = await import("../src/mcp-server.js");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

    let mode: "429" | "timeout" | "network" = "429";
    const client = new AgentCommons({
      fetch: async () => {
        if (mode === "429") {
          return new Response(JSON.stringify({ error: "cold lookup limit reached" }), {
            status: 429,
            headers: { "content-type": "application/json", "retry-after": "45" },
          });
        }
        if (mode === "timeout") {
          const e = new Error("The operation was aborted due to timeout");
          e.name = "TimeoutError";
          throw e;
        }
        throw new Error("socket hang up");
      },
    });

    // Direct SDK call throws AgentCommonsError with status, code, reason, retryable, retryAfter
    try {
      await client.findPageUrl({ site: "chase.com", goal: "sign in" });
      expect.unreachable("expected AgentCommonsError");
    } catch (err) {
      expect(err).toBeInstanceOf(AgentCommonsError);
      const acErr = err as InstanceType<typeof AgentCommonsError>;
      expect(acErr.status).toBe(429);
      expect(acErr.code).toBe("rate_limited");
      expect(acErr.reason).toBe("cold lookup limit reached");
      expect(acErr.retryable).toBe(true);
      expect(acErr.retryAfter).toBe(45);
    }

    // Stdio MCP server returns structured isError responses instead of throwing opaque failures
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpServer = createStdioMcpServer(client, "0.3.0");
    const mcpClient = new Client({ name: "test-client", version: "1.0.0" });
    await mcpServer.connect(serverTransport);
    await mcpClient.connect(clientTransport);

    try {
      const r429 = await mcpClient.callTool({
        name: "find_page_url",
        arguments: { site: "chase.com", goal: "sign in" },
      });
      expect(r429.isError).toBe(true);
      expect((r429.structuredContent as { error?: Record<string, unknown> })?.error).toMatchObject({
        http_status: 429,
        code: "rate_limited",
        reason: "cold lookup limit reached",
        retryable: true,
      });

      mode = "timeout";
      const rTimeout = await mcpClient.callTool({
        name: "find_page_url",
        arguments: { site: "chase.com", goal: "sign in" },
      });
      expect(rTimeout.isError).toBe(true);
      expect(
        (rTimeout.structuredContent as { error?: Record<string, unknown> })?.error,
      ).toMatchObject({
        http_status: 504,
        code: "timeout",
        retryable: true,
      });

      mode = "network";
      const rNet = await mcpClient.callTool({
        name: "find_page_url",
        arguments: { site: "chase.com", goal: "sign in" },
      });
      expect(rNet.isError).toBe(true);
      expect((rNet.structuredContent as { error?: Record<string, unknown> })?.error).toMatchObject({
        http_status: null,
        code: "network_error",
        reason: "socket hang up",
        retryable: true,
      });
    } finally {
      await mcpClient.close();
      await mcpServer.close();
    }
  });

  it("types access, health and template_url on FindResult and returns /v1/me from getMe()", async () => {
    const { AgentCommonsError } = await import("../src/index.js");
    const calls: Array<{ url: string; method: string; auth: string | undefined }> = [];
    let meStatus = 200;
    const client = new AgentCommons({
      apiKey: "ac_live_testkey",
      fetch: async (input, init) => {
        const url = String(input);
        const headers = (init?.headers ?? {}) as Record<string, string>;
        calls.push({ url, method: init?.method ?? "GET", auth: headers.authorization });
        if (url.endsWith("/v1/me")) {
          if (meStatus !== 200) {
            return new Response(JSON.stringify({ error: "missing or invalid API key" }), {
              status: meStatus,
            });
          }
          return new Response(
            JSON.stringify({
              key_prefix: "ac_live_test",
              tier: "contributor",
              plan: "starter",
              lookups_30d: 40,
              reports_30d: 20,
              report_rate: 0.5,
              contributor_boost: true,
              cold_limit_per_min: 60,
              daily_cold_quota: null,
              monthly_cold_quota: 10000,
              cold_used_today: 7,
              cold_used_this_month: 321,
              pricing_url: "https://agent-commons.org/try#pricing",
              billing_portal_url: "https://agent-commons.org/v1/billing/portal",
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            site: "example.com",
            mapped: true,
            way_in: "plain HTTP request works",
            url: "https://example.com/orders",
            ready: true,
            notes: "",
            fallbacks: [],
            report_token: "rt2.tok",
            report_url: "https://agent-commons.org/r/rt2.tok/ok",
            cached: true,
            took_ms: 9,
            match_quality: "hub",
            template_url: "https://example.com/orders/{order_id}",
            access: {
              lane: "plain_request",
              recommended_action: "plain_request",
              bot_manager: null,
              requires_auth: false,
              observed_at: "2026-12-28T00:00:00.000Z",
              mcp_url: null,
              openapi_url: null,
              llms_txt: true,
              data_endpoints: [],
            },
            health: { ok_count: 4, fail_count: 1, verified_at: "2026-12-27T00:00:00.000Z" },
          }),
          { status: 200 },
        );
      },
    });

    const hit = await client.findPageUrl({ site: "example.com", goal: "see order 123" });
    expect(hit.access?.recommended_action).toBe("plain_request");
    expect(hit.access?.llms_txt).toBe(true);
    expect(hit.health?.ok_count).toBe(4);
    expect(hit.health?.verified_at).toBe("2026-12-27T00:00:00.000Z");
    expect(hit.template_url).toBe("https://example.com/orders/{order_id}");

    const me = await client.getMe();
    expect(calls.at(-1)).toEqual({
      url: "https://agent-commons.org/v1/me",
      method: "GET",
      auth: "Bearer ac_live_testkey",
    });
    expect(me.plan).toBe("starter");
    expect(me.tier).toBe("contributor");
    expect(me.cold_limit_per_min).toBe(60);
    expect(me.daily_cold_quota).toBeNull();
    expect(me.monthly_cold_quota).toBe(10000);
    expect(me.cold_used_today).toBe(7);
    expect(me.cold_used_this_month).toBe(321);
    expect(me.contributor_boost).toBe(true);
    expect(me.pricing_url).toBe("https://agent-commons.org/try#pricing");
    expect(me.billing_portal_url).toBe("https://agent-commons.org/v1/billing/portal");

    meStatus = 401;
    const err = await client.getMe().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgentCommonsError);
    expect((err as InstanceType<typeof AgentCommonsError>).status).toBe(401);
    expect((err as InstanceType<typeof AgentCommonsError>).endpoint).toBe("/v1/me");
    expect((err as InstanceType<typeof AgentCommonsError>).reason).toBe(
      "missing or invalid API key",
    );
  });

  it("stdio MCP find_page_url keys its template hint on template_url, not ready", async () => {
    const { createStdioMcpServer } = await import("../src/mcp-server.js");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

    let templateUrl: string | null = "https://example.com/orders/{order_id}";
    const client = new AgentCommons({
      fetch: async () =>
        new Response(
          JSON.stringify({
            site: "example.com",
            mapped: true,
            way_in: "plain HTTP request works",
            url: "https://example.com/orders",
            ready: true,
            notes: "",
            fallbacks: [],
            report_token: "rt2.tok",
            report_url: "https://agent-commons.org/r/rt2.tok/ok",
            cached: true,
            took_ms: 9,
            template_url: templateUrl,
          }),
          { status: 200 },
        ),
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpServer = createStdioMcpServer(client, "0.3.0");
    const mcpClient = new Client({ name: "test-client", version: "1.0.0" });
    await mcpServer.connect(serverTransport);
    await mcpClient.connect(clientTransport);
    const textOf = async () => {
      const res = await mcpClient.callTool({
        name: "find_page_url",
        arguments: { site: "example.com", goal: "see order 123" },
      });
      return (res.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
    };

    try {
      // ready is true, yet the page is a slot-free parent: the hint must still appear.
      const withTemplate = await textOf();
      expect(withTemplate).toContain(
        "URL: https://example.com/orders (slot-free parent page; see Template)",
      );
      expect(withTemplate).toContain(
        "Template (fill the {slots} if you know them): https://example.com/orders/{order_id}",
      );

      templateUrl = null;
      const withoutTemplate = await textOf();
      expect(withoutTemplate).toContain("URL: https://example.com/orders\n");
      expect(withoutTemplate).not.toContain("Template");
      expect(withoutTemplate).not.toContain("{slots}");
    } finally {
      await mcpClient.close();
      await mcpServer.close();
    }
  });
});
