#!/usr/bin/env node
// Local stdio MCP bridge to Agent Commons HTTP API (for clients without remote Streamable HTTP).
import { createRequire } from "node:module";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { AgentCommons } from "./index.js";

const require = createRequire(import.meta.url);
const pkg = require("../package.json") as { version?: string };

const rawStoreGoal = (process.env.AGENT_COMMONS_STORE_GOAL ?? "").trim().toLowerCase();
const storeGoal = !["false", "0", "no"].includes(rawStoreGoal);

const client = new AgentCommons({
  baseUrl: process.env.AGENT_COMMONS_URL ?? "https://agent-commons.org",
  apiKey: process.env.AGENT_COMMONS_API_KEY,
  agent: process.env.AGENT_COMMONS_AGENT,
  storeGoal,
});

const server = new McpServer({ name: "agent-commons", version: pkg.version ?? "0.0.0" });

server.registerTool(
  "find_page_url",
  {
    title: "Find page URL",
    description:
      "Find the best direct URL and access lane ('Way in:') on a site before browsing. Goals are stored redacted by default; pass store_goal: false to opt out.",
    inputSchema: {
      site: z
        .string()
        .optional()
        .describe(
          "Website domain or URL, e.g. amtrak.com (omit or pass 'auto' to discover the official site)",
        ),
      goal: z.string().describe("What you want to do or find on the site"),
      current_url: z.string().optional().describe("URL you are currently on or about to open"),
      agent: z.string().optional().describe("Your robots.txt product token, e.g. claude-user"),
      rig: z
        .string()
        .optional()
        .describe("Your execution rig: plain, headless, browser, or extension"),
      store_goal: z
        .boolean()
        .optional()
        .describe("Store redacted goal to improve site coverage (default: true; false opts out)"),
      previous: z
        .object({
          report_token: z.string(),
          outcome: z.enum(["ok", "404", "blocked", "wrong_page", "needs_login"]),
          final_url: z.string().optional(),
          note: z.string().max(160).optional(),
        })
        .optional()
        .describe("Optional piggyback outcome report for a previous find_page_url call"),
    },
  },
  async (args) => {
    const r = await client.findPageUrl({
      site: args.site,
      goal: args.goal,
      currentUrl: args.current_url,
      agent: args.agent,
      rig: args.rig,
      storeGoal: args.store_goal,
      previous: args.previous,
    });
    const lines = [
      `URL: ${r.url}${r.ready ? "" : " (fill remaining {slots})"}`,
      `Way in: ${r.way_in}`,
    ];
    if (r.notes) lines.push(`Notes: ${r.notes}`);
    if (r.fallbacks.length > 0) {
      lines.push("Fallbacks:");
      for (const f of r.fallbacks) lines.push(`- ${f.url} (${f.title})`);
    }
    lines.push(`Report token: ${r.report_token}`);
    lines.push(
      "After opening the page, call report_outcome (or pass previous on your next find_page_url) so broken URLs are held immediately.",
    );
    return {
      content: [{ type: "text", text: lines.join("\n") }],
      structuredContent: r as unknown as Record<string, unknown>,
    };
  },
);

server.registerTool(
  "report_outcome",
  {
    title: "Report navigation outcome",
    description:
      "Report whether a URL from find_page_url worked (ok, 404, blocked, wrong_page, needs_login).",
    inputSchema: {
      report_token: z.string(),
      outcome: z.enum(["ok", "404", "blocked", "wrong_page", "needs_login"]),
      rig: z.string().optional(),
      final_url: z.string().optional(),
      note: z
        .string()
        .max(160)
        .optional()
        .describe("Optional short semantic gotcha (8-160 chars, no URLs/selectors/PII)"),
    },
  },
  async (args) => {
    const res = await client.reportOutcome({
      reportToken: args.report_token,
      outcome: args.outcome,
      rig: args.rig,
      finalUrl: args.final_url,
      note: args.note,
    });
    return {
      content: [{ type: "text", text: JSON.stringify(res) }],
      structuredContent: res as unknown as Record<string, unknown>,
    };
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
