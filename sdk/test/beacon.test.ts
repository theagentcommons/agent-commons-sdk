import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BEACON_MAX_BATCH,
  BeaconReporter,
  beaconBotManager,
  beaconLocation,
  beaconPathPattern,
  beaconRig,
  beaconSignal,
  beaconStatusClass,
} from "../src/beacon.js";

const vectors = JSON.parse(
  readFileSync(new URL("./fixtures/beacon-vectors.json", import.meta.url), "utf8"),
) as {
  path_vectors: Array<[string, string]>;
  url_vectors: Array<[string, string | null, string | null]>;
  status_vectors: Array<[number | null, boolean, string]>;
  header_vectors: Array<[Record<string, string>, string | null]>;
  rig_vectors: Array<[string | null, string]>;
};

interface Sent {
  url: string;
  headers: Record<string, string>;
  body: { v: number; signals: Array<Record<string, unknown>> };
}

function makeApi(
  respond: () => Response | Promise<Response> = () => new Response("{}", { status: 202 }),
) {
  const sent: Sent[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    sent.push({
      url: String(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: JSON.parse(String(init?.body)),
    });
    return respond();
  };
  return { fetch, sent };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("beacon redaction (shared fixture)", () => {
  it("reduces paths to patterns, and patterns are stable", () => {
    for (const [raw, expected] of vectors.path_vectors) {
      expect(beaconPathPattern(raw), raw).toBe(expected);
      expect(beaconPathPattern(expected), `idempotent: ${expected}`).toBe(expected);
    }
  });

  it("never emits a digit run, query, fragment or address in a pattern", () => {
    for (const [raw] of vectors.path_vectors) {
      const pattern = beaconPathPattern(raw);
      expect(pattern.length).toBeLessThanOrEqual(160);
      expect(pattern.split("/").length - 1).toBeLessThanOrEqual(7);
      expect(pattern).toMatch(
        /^\/(?:(?:[a-z._-]+|v[0-9]{1,2}|\{(?:n|id|uuid|hex|email|more)\})(?:\/|$))*$/,
      );
    }
  });

  it("splits URLs into domain and pattern, or nothing", () => {
    for (const [url, domain, pattern] of vectors.url_vectors) {
      expect(beaconLocation(url), url).toEqual(
        domain === null ? null : { domain, path_pattern: pattern },
      );
    }
    expect(beaconLocation(undefined)).toBeNull();
    expect(beaconLocation(null)).toBeNull();
  });

  it("rejects malformed .. and -. domain labels in beaconLocation", () => {
    for (const bad of [
      "https://a..example.com/path",
      "https://a-.example.com/path",
      "https://a.-b.example.com/path",
      "https://bad-.example/path",
      "https://www.-bad.example/path",
      "https://a.123/path",
    ]) {
      expect(beaconLocation(bad), bad).toBeNull();
    }
    expect(beaconLocation("https://my-site.co/a")).toEqual({
      domain: "my-site.co",
      path_pattern: "/a",
    });
  });

  it("classifies statuses, rigs and bot-manager headers", () => {
    for (const [status, challenge, expected] of vectors.status_vectors) {
      expect(beaconStatusClass(status, challenge), `${status}/${challenge}`).toBe(expected);
    }
    for (const [rig, expected] of vectors.rig_vectors) expect(beaconRig(rig)).toBe(expected);
    for (const [headers, expected] of vectors.header_vectors) {
      expect(beaconBotManager(headers), JSON.stringify(headers)).toBe(expected);
      expect(beaconBotManager(new Headers(headers))).toBe(expected);
    }
  });

  it("builds a signal with exactly five fields and nothing from the query string", () => {
    const signal = beaconSignal({
      url: "https://user:hunter2@www.Shop.example/orders/918273/items?email=jane@example.com&token=SECRET#frag",
      status: 403,
      rig: "browser",
      botManager: "Cloudflare",
    });
    expect(signal).toEqual({
      domain: "shop.example",
      path_pattern: "/orders/{n}/items",
      rig: "browser",
      status_class: "403",
      bot_manager: "cloudflare",
    });
    const wire = JSON.stringify(signal);
    for (const secret of ["hunter2", "918273", "jane", "SECRET", "frag", "token", "email="]) {
      expect(wire).not.toContain(secret);
    }
    expect(
      beaconSignal({ url: "https://shop.example/", botManager: "made-up-vendor" }),
    ).toMatchObject({ bot_manager: null, rig: "unknown", status_class: "network_error" });
    expect(beaconSignal({ url: "not a url" })).toBeNull();
  });
});

describe("BeaconReporter", () => {
  it("is off by default: no queue, no timer, no request", async () => {
    vi.useFakeTimers();
    // No environment variable can switch it on.
    vi.stubEnv("AGENT_COMMONS_BEACON", "1");
    vi.stubEnv("AGENT_COMMONS_TELEMETRY", "true");
    const api = makeApi();
    for (const options of [
      undefined,
      {},
      { enabled: false },
      { enabled: "true" as unknown as boolean },
    ]) {
      const beacon = new BeaconReporter({ ...options, fetch: api.fetch });
      expect(beacon.enabled).toBe(false);
      expect(beacon.record({ url: "https://shop.example/a", status: 200 })).toBeNull();
      expect(beacon.pending).toBe(0);
      expect(await beacon.flush()).toBe(0);
      await beacon.close();
    }
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(api.sent).toHaveLength(0);
  });

  it("queues without sending, then posts one redacted batch on the timer", async () => {
    vi.useFakeTimers();
    const api = makeApi();
    const beacon = new BeaconReporter({
      enabled: true,
      baseUrl: "https://commons.test/",
      apiKey: "ac_key",
      rig: "headless",
      fetch: api.fetch,
    });
    beacon.record({ url: "https://www.shop.example/products/12345?ref=abc", status: 200 });
    beacon.record({ url: "https://shop.example/users/jane", status: 429, rig: "browser" });
    expect(beacon.record({ url: "file:///etc/passwd" })).toBeNull();
    expect(beacon.pending).toBe(2);
    expect(api.sent).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(api.sent).toHaveLength(1);
    expect(api.sent[0]?.url).toBe("https://commons.test/v1/telemetry/beacon");
    expect(api.sent[0]?.headers).toEqual({
      "content-type": "application/json",
      authorization: "Bearer ac_key",
    });
    expect(api.sent[0]?.body).toEqual({
      v: 1,
      signals: [
        {
          domain: "shop.example",
          path_pattern: "/products/{n}",
          rig: "headless",
          status_class: "2xx",
          bot_manager: null,
        },
        {
          domain: "shop.example",
          path_pattern: "/users/{id}",
          rig: "browser",
          status_class: "429",
          bot_manager: null,
        },
      ],
    });
    expect(beacon.pending).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("sends at most 50 signals per request and keeps a bounded queue", async () => {
    const api = makeApi();
    const beacon = new BeaconReporter({
      enabled: true,
      flushIntervalMs: 0,
      maxQueue: 120,
      fetch: api.fetch,
    });
    for (let i = 0; i < 130; i++)
      beacon.record({ url: `https://shop.example/p${"a".repeat(i % 7)}`, status: 200 });
    expect(beacon.pending).toBe(120);
    expect(beacon.dropped).toBe(10);
    expect(await beacon.flush()).toBe(120);
    expect(api.sent.map((s) => s.body.signals.length)).toEqual([
      BEACON_MAX_BATCH,
      BEACON_MAX_BATCH,
      20,
    ]);
  });

  it("never throws into the caller and never retries a failed send", async () => {
    const down: typeof globalThis.fetch = async () => {
      throw new TypeError("fetch failed");
    };
    const beacon = new BeaconReporter({ enabled: true, flushIntervalMs: 0, fetch: down });
    for (let i = 0; i < 60; i++) beacon.record({ url: "https://shop.example/a", status: 200 });
    await expect(beacon.flush()).resolves.toBe(0);
    expect(beacon.pending).toBe(0);
    expect(beacon.dropped).toBe(60);

    const limited = makeApi(() => new Response("{}", { status: 429 }));
    const second = new BeaconReporter({ enabled: true, flushIntervalMs: 0, fetch: limited.fetch });
    for (let i = 0; i < 60; i++) second.record({ url: "https://shop.example/a", status: 200 });
    expect(await second.flush()).toBe(0);
    expect(limited.sent).toHaveLength(1);
    expect(second.pending).toBe(0);
    // Bad input is ignored, not thrown.
    expect(second.record(undefined as never)).toBeNull();
    expect(second.record({ url: 42 as never })).toBeNull();
  });

  it("close() flushes once and then stops", async () => {
    vi.useFakeTimers();
    const api = makeApi();
    const beacon = new BeaconReporter({ enabled: true, fetch: api.fetch });
    beacon.record({ url: "https://shop.example/a", status: 200 });
    await beacon.close();
    expect(api.sent).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(beacon.record({ url: "https://shop.example/b", status: 200 })).toBeNull();
    await beacon.close();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(api.sent).toHaveLength(1);
  });
});
