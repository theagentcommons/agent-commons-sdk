// Reusable stdio MCP server factory with structured tool errors.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { type AgentCommons, AgentCommonsError } from "./index.js";

export interface StdioMcpErrorDetail {
  http_status: number | null;
  code: string;
  reason: string;
  retryable: boolean;
  hint: string;
}

export function classifySdkError(err: unknown): StdioMcpErrorDetail {
  if (err instanceof AgentCommonsError) {
    const status = err.status ?? null;
    const hint =
      status === 429
        ? `Retry after ${err.retryAfter ?? 60}s, set AGENT_COMMONS_API_KEY, or browse the site directly.`
        : status === 400
          ? "Check the site domain and goal parameters (e.g. site: 'amtrak.com')."
          : status === 404
            ? "Pass site explicitly (e.g. amtrak.com) or browse the site directly."
            : "Retry once or fall back to browsing the site directly.";
    return {
      http_status: status,
      code: err.code,
      reason: err.reason,
      retryable: err.retryable,
      hint,
    };
  }
  if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
    return {
      http_status: 504,
      code: "timeout",
      reason: err.message || "Request to Agent Commons timed out.",
      retryable: true,
      hint: "Retry once, raise AGENT_COMMONS_TIMEOUT_MS, or fall back to browsing the site directly.",
    };
  }
  const msg = err instanceof Error ? err.message : String(err);
  return {
    http_status: null,
    code: "network_error",
    reason: msg || "Failed to reach Agent Commons API.",
    retryable: true,
    hint: "Check network connectivity or AGENT_COMMONS_URL, or fall back to browsing directly.",
  };
}

function formatSdkToolError(err: unknown) {
  const detail = classifySdkError(err);
  const statusLabel = detail.http_status !== null ? `${detail.http_status} ` : "";
  return {
    isError: true as const,
    content: [
      {
        type: "text" as const,
        text: `Error (${statusLabel}${detail.code}): ${detail.reason}\nHint: ${detail.hint}`,
      },
    ],
    structuredContent: { ok: false, error: detail } as unknown as Record<string, unknown>,
  };
}

export function createStdioMcpServer(client: AgentCommons, version = "0.0.0"): McpServer {
  const server = new McpServer({ name: "agent-commons", version });

  server.registerTool(
    "find_page_url",
    {
      title: "Find page URL",
      description:
        "Find the best direct URL and access lane ('Way in:') on a site before browsing. If a previous URL didn't work, pass previous: { report_token, outcome, note } to report it AND immediately get a Plan-B alternative. Goals are stored redacted by default; pass store_goal: false to opt out.",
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
            data_endpoint: z.string().max(512).optional(),
          })
          .optional()
          .describe("Optional piggyback outcome report for a previous find_page_url call"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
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
        if (r.template_url) lines.push(`Template: ${r.template_url}`);
        if (r.notes) lines.push(`Notes: ${r.notes}`);
        if (r.fallbacks.length > 0) {
          lines.push("Fallbacks:");
          for (const f of r.fallbacks) lines.push(`- ${f.url} (${f.title})`);
        }
        lines.push(`Report token: ${r.report_token}`);
        lines.push(
          "If this URL didn't work, call find_page_url again with previous: { report_token, outcome, note } to report it and get a Plan-B URL immediately; otherwise piggyback previous on your next call (or call report_outcome).",
        );
        return {
          content: [{ type: "text", text: lines.join("\n") }],
          structuredContent: r as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return formatSdkToolError(err);
      }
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
        data_endpoint: z
          .string()
          .max(512)
          .optional()
          .describe(
            "Optional same-site public read-only JSON/OpenAPI/MCP URL discovered on this site (worker-verified before publishing)",
          ),
      },
    },
    async (args) => {
      try {
        const res = await client.reportOutcome({
          reportToken: args.report_token,
          outcome: args.outcome,
          rig: args.rig,
          finalUrl: args.final_url,
          note: args.note,
          dataEndpoint: args.data_endpoint,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(res) }],
          structuredContent: res as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return formatSdkToolError(err);
      }
    },
  );

  return server;
}
