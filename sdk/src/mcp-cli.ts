#!/usr/bin/env node
// Local stdio MCP bridge to Agent Commons HTTP API (for clients without remote Streamable HTTP).
import { createRequire } from "node:module";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { AgentCommons } from "./index.js";
import { createStdioMcpServer } from "./mcp-server.js";

const require = createRequire(import.meta.url);
const pkg = require("../package.json") as { version?: string };

const rawStoreGoal = (process.env.AGENT_COMMONS_STORE_GOAL ?? "").trim().toLowerCase();
const storeGoal = !["false", "0", "no"].includes(rawStoreGoal);
const rawTimeout = Number.parseInt(process.env.AGENT_COMMONS_TIMEOUT_MS ?? "", 10);
const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : 10_000;

const client = new AgentCommons({
  baseUrl: process.env.AGENT_COMMONS_URL ?? "https://agent-commons.org",
  apiKey: process.env.AGENT_COMMONS_API_KEY,
  agent: process.env.AGENT_COMMONS_AGENT,
  storeGoal,
  timeoutMs,
});

const server = createStdioMcpServer(client, pkg.version ?? "0.0.0");
const transport = new StdioServerTransport();
await server.connect(transport);
