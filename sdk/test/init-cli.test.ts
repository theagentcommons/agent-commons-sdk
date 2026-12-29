import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  addServer,
  configPathFor,
  detectConfigs,
  main,
  parseArgs,
  smokeTest,
} from "../src/init-cli.js";

const dirs: string[] = [];
function tempDir() {
  const path = mkdtempSync(join(tmpdir(), "ac-init-"));
  dirs.push(path);
  return path;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("sdk init CLI", () => {
  it("parses init, client, dry-run, and help flags", () => {
    expect(parseArgs(["init", "--dry-run", "--client", "cursor"])).toEqual({
      help: false,
      dryRun: true,
      client: "cursor",
    });
    expect(parseArgs(["--help"]).help).toBe(true);
    expect(() => parseArgs(["--client", "unknown"])).toThrow(/--client/);
    expect(() => parseArgs(["--bogus"])).toThrow(/unknown option/);
  });

  it("detects existing supported config files", () => {
    const home = tempDir();
    const cursorPath = configPathFor("cursor", home);
    mkdirSync(join(home, ".cursor"), { recursive: true });
    writeFileSync(cursorPath, "{}");
    expect(detectConfigs(home)).toEqual([{ name: "cursor", path: cursorPath }]);
  });

  it("dry runs without writing, backs up existing files, and omits backupPath for new files", () => {
    const dir = tempDir();
    const existing = join(dir, "mcp.json");
    writeFileSync(existing, '{"other":true}\n');

    const dry = addServer(existing, true);
    expect(dry.existed).toBe(true);
    expect(dry.backupPath).toBe(`${existing}.bak`);
    expect(existsSync(`${existing}.bak`)).toBe(false);
    expect(readFileSync(existing, "utf8")).toBe('{"other":true}\n');

    const updated = addServer(existing);
    expect(updated.backupPath).toBe(`${existing}.bak`);
    expect(readFileSync(`${existing}.bak`, "utf8")).toBe('{"other":true}\n');
    expect(JSON.parse(readFileSync(existing, "utf8"))).toMatchObject({
      other: true,
      mcpServers: { "agent-commons": { type: "http", url: "https://agent-commons.org/mcp" } },
    });

    const fresh = join(dir, "nested/new.json");
    const created = addServer(fresh);
    expect(created.existed).toBe(false);
    expect(created.backupPath).toBeNull();
    expect(existsSync(`${fresh}.bak`)).toBe(false);
    expect(JSON.parse(readFileSync(fresh, "utf8"))).toEqual({
      mcpServers: { "agent-commons": { type: "http", url: "https://agent-commons.org/mcp" } },
    });
  });

  it("creates missing config when --client is explicitly passed and runs smoke checks", async () => {
    const home = tempDir();
    const seen: string[] = [];
    vi.spyOn(console, "log").mockImplementation(() => {});
    await main(["init", "--client", "cursor"], {
      home,
      fetchFn: (async (input: Parameters<typeof fetch>[0]) => {
        seen.push(String(input));
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
    });
    const cursorPath = configPathFor("cursor", home);
    expect(existsSync(cursorPath)).toBe(true);
    expect(seen).toEqual([
      "https://agent-commons.org/healthz",
      "https://agent-commons.org/v1/site/amtrak.com",
    ]);
  });

  it("fails smokeTest cleanly on non-200 response", async () => {
    await expect(
      smokeTest((async () => new Response("down", { status: 503 })) as typeof fetch),
    ).rejects.toThrow(/HTTP 503/);
  });
});
