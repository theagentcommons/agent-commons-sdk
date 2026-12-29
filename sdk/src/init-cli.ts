#!/usr/bin/env node
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const MCP_URL = "https://agent-commons.org/mcp";
export type ClientName = "claude-desktop" | "claude-code" | "cursor" | "windsurf" | "openclaw";

const CONFIG_PATHS: Record<ClientName, (home: string) => string> = {
  "claude-desktop": (home) =>
    join(home, "Library/Application Support/Claude/claude_desktop_config.json"),
  "claude-code": (home) => join(home, ".claude.json"),
  cursor: (home) => join(home, ".cursor/mcp.json"),
  windsurf: (home) => join(home, ".codeium/windsurf/mcp_config.json"),
  openclaw: (home) => join(home, ".openclaw/openclaw.json"),
};

export interface ParsedInitArgs {
  help: boolean;
  dryRun: boolean;
  client?: ClientName;
}

export function parseArgs(args: string[]): ParsedInitArgs {
  let rest = args;
  if (rest[0] === "init") rest = rest.slice(1);
  let dryRun = false;
  let client: ClientName | undefined;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--client") {
      const value = rest[++i] as ClientName | undefined;
      if (!value || !(value in CONFIG_PATHS)) {
        throw new Error(`--client must be one of: ${Object.keys(CONFIG_PATHS).join(", ")}`);
      }
      client = value;
    } else if (arg === "--help" || arg === "-h") {
      return { help: true, dryRun, client };
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }
  return { help: false, dryRun, client };
}

export function configPathFor(client: ClientName, home = homedir()): string {
  return CONFIG_PATHS[client](home);
}

export function detectConfigs(home = homedir()): Array<{ name: ClientName; path: string }> {
  return (Object.entries(CONFIG_PATHS) as Array<[ClientName, (h: string) => string]>)
    .map(([name, resolver]) => ({ name, path: resolver(home) }))
    .filter(({ path }) => existsSync(path));
}

export function addServer(
  path: string,
  dryRun = false,
): { path: string; existed: boolean; backupPath: string | null; config: Record<string, unknown> } {
  const existed = existsSync(path);
  const original = existed ? readFileSync(path, "utf8") : "{}\n";
  let config: Record<string, unknown>;
  try {
    const parsed = JSON.parse(original);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("root must be a JSON object");
    }
    config = parsed as Record<string, unknown>;
  } catch {
    throw new Error(`invalid JSON in ${path}; file was not changed`);
  }
  const servers = config.mcpServers;
  if (
    servers !== undefined &&
    (!servers || typeof servers !== "object" || Array.isArray(servers))
  ) {
    throw new Error(`mcpServers must be a JSON object in ${path}; file was not changed`);
  }
  const next: Record<string, unknown> = {
    ...config,
    mcpServers: {
      ...(servers as Record<string, unknown> | undefined),
      "agent-commons": { type: "http", url: MCP_URL },
    },
  };
  const backupPath = existed ? `${path}.bak` : null;
  if (!dryRun) {
    mkdirSync(dirname(path), { recursive: true });
    if (existed && backupPath) copyFileSync(path, backupPath);
    writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  }
  return { path, existed, backupPath, config: next };
}

export async function smokeTest(
  fetchFn: typeof fetch = fetch,
  baseUrl = "https://agent-commons.org",
): Promise<void> {
  const origin = baseUrl.replace(/\/+$/, "");
  for (const path of ["/healthz", "/v1/site/amtrak.com"]) {
    const response = await fetchFn(`${origin}${path}`, {
      headers: { "user-agent": "AgentCommonsInit/0.3 (+https://agent-commons.org)" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`${path} returned HTTP ${response.status}`);
    await response.body?.cancel();
  }
}

export async function main(
  args = process.argv.slice(2),
  opts: { home?: string; fetchFn?: typeof fetch } = {},
): Promise<void> {
  const parsed = parseArgs(args);
  if (parsed.help) {
    console.log(
      "Usage: npx @theagentcommons/sdk init [--dry-run] [--client claude-desktop|claude-code|cursor|windsurf|openclaw]",
    );
    return;
  }
  const home = opts.home ?? homedir();
  const selected = parsed.client
    ? [{ name: parsed.client, path: configPathFor(parsed.client, home) }]
    : detectConfigs(home);
  if (selected.length === 0) {
    throw new Error(
      "no supported MCP config found; pass --client <name> to create one (claude-desktop, claude-code, cursor, windsurf, openclaw)",
    );
  }
  for (const entry of selected) {
    const result = addServer(entry.path, parsed.dryRun);
    const backupNote = !parsed.dryRun && result.backupPath ? ` (backup: ${result.backupPath})` : "";
    console.log(
      `${parsed.dryRun ? "would update" : result.existed ? "updated" : "created"} ${entry.name}: ${entry.path}${backupNote}`,
    );
  }
  if (parsed.dryRun) return;
  await smokeTest(opts.fetchFn);
  console.log("Agent Commons MCP smoke checks passed.");
}

if (process.argv[1]?.endsWith("init-cli.js") || process.argv[1]?.endsWith("init-cli.ts")) {
  main().catch((error: unknown) => {
    console.error(`init failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
