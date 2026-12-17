import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { SportyBetClient, SportyBetError } from "../src/client.js";
import { loadConfig } from "../src/config.js";
import type { SharedStore, SharedRateLimitResult } from "../src/sharedStore.js";
import type { SportyBetFixture } from "../src/types.js";
import { sportybetBookBet } from "../src/tools.js";

const fixtureFile = (name: string) =>
  JSON.parse(
    readFileSync(resolve(import.meta.dirname, "fixtures", name), "utf8"),
  );

function testClient() {
  return new SportyBetClient(
    loadConfig({
      SPORTYBET_MIN_INTERVAL_MS: "0",
      SPORTYBET_MAX_CONCURRENCY: "10",
      SPORTYBET_MAX_RETRIES: "2",
      SPORTYBET_CACHE_TTL_MS: "0",
      SPORTYBET_TIMEOUT_MS: "500",
    }),
  );
}

type FetchCall = { url: string; init?: RequestInit };
const calls: FetchCall[] = [];

class TestSharedStore implements SharedStore {
  readonly pages = new Map<string, SportyBetFixture[]>();
  readonly cooldowns = new Map<string, number>();
  readonly locks = new Map<string, string>();
  rateLimitAllowed = true;
  unavailable = false;

  async getFixturePage(key: string) {
    if (this.unavailable) throw new Error("store unavailable");
    return this.pages.get(key) ?? null;
  }

  async setFixturePage(key: string, fixtures: SportyBetFixture[]) {
    if (this.unavailable) throw new Error("store unavailable");
    this.pages.set(key, fixtures);
  }

  async acquireFixturePageLock(key: string, token: string) {
    if (this.unavailable) throw new Error("store unavailable");
    if (this.locks.has(key)) return false;
    this.locks.set(key, token);
    return true;
  }

  async releaseFixturePageLock(key: string, token: string) {
    if (this.unavailable) throw new Error("store unavailable");
    if (this.locks.get(key) === token) this.locks.delete(key);
  }

  async getCooldown(key: string) {
    if (this.unavailable) throw new Error("store unavailable");
    return this.cooldowns.get(key) ?? null;
  }

  async setCooldown(key: string, until: number) {
    if (this.unavailable) throw new Error("store unavailable");
    this.cooldowns.set(key, until);
  }

  async takeRateLimitSlot(): Promise<SharedRateLimitResult> {
    if (this.unavailable) throw new Error("store unavailable");
    return { allowed: this.rateLimitAllowed, retryAfterSeconds: 30 };
  }
}

function mockFetch(
  handler: (call: FetchCall) =>
    | {
        status: number;
        body: unknown;
        headers?: HeadersInit;
      }
    | Promise<{ status: number; body: unknown; headers?: HeadersInit }>,
) {
  calls.length = 0;
  globalThis.fetch = (async (
    url: string | URL | Request,
    init?: RequestInit,
  ) => {
    const call = { url: String(url), init };
    calls.push(call);
    const { status, body, headers } = await handler(call);
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: new Headers(headers),
      text: async () =>
        body === undefined
          ? ""
          : typeof body === "string"
            ? body
            : JSON.stringify(body),
    } as unknown as Response;
  }) as typeof fetch;
}

test("successful fixture fetch normalizes and caches-free returns data", async () => {
  mockFetch(() => ({ status: 200, body: fixtureFile("fixtures.json") }));
  const client = testClient();
  const fixtures = await client.getFixtures();
  assert.ok(fixtures.length > 0);
  const call = calls.find((c) => c.url.includes("pcUpcomingEvents"));
  assert.ok(call);
  const headers = call.init?.headers as Record<string, string>;
  assert.equal(headers["User-Agent"], "SportyBet-MCP/1.0.0");
  assert.equal(headers.Origin, "https://www.sportybet.com");
  assert.equal(headers.Referer, "https://www.sportybet.com/");
});

test("event-targeted fixture fetch stops once requested events are found", async () => {
  const events = Array.from({ length: 100 }, (_, index) => ({
    eventId: `sr:match:${index}`,
    estimateStartTime: Date.now() + 60_000,
  }));
  mockFetch(() => ({
    status: 200,
    body: { bizCode: 10000, data: { tournaments: [{ events }] } },
  }));
  const fixtures = await testClient().getFixtures({
    eventIds: ["sr:match:0", "sr:match:99"],
    maxPages: 20,
  });
  assert.equal(fixtures.length, 100);
  assert.equal(
    calls.length,
    1,
    "should stop after the page containing every requested event",
  );
});

test("shared fixture cache serves a second client without another upstream request", async () => {
  mockFetch(() => ({ status: 200, body: fixtureFile("fixtures.json") }));
  const store = new TestSharedStore();
  const config = loadConfig({
    SPORTYBET_MIN_INTERVAL_MS: "0",
    SPORTYBET_CACHE_TTL_MS: "90000",
  });
  const first = await new SportyBetClient(config, store).getFixtures();
  const second = await new SportyBetClient(config, store).getFixtures();
  assert.ok(first.length > 0);
  assert.deepEqual(second, first);
  assert.equal(
    calls.length,
    1,
    "second client should read the shared page cache",
  );
});

test("in-flight fixture requests share one upstream fetch", async () => {
  mockFetch(() => ({ status: 200, body: fixtureFile("fixtures.json") }));
  const client = testClient();
  const [first, second] = await Promise.all([
    client.getFixtures(),
    client.getFixtures(),
  ]);
  assert.deepEqual(second, first);
  assert.equal(calls.length, 1);
});

test("shared fixture lock deduplicates cache misses across clients", async () => {
  const raw = fixtureFile("fixtures.json");
  mockFetch(async () => {
    await new Promise((resolve) => setTimeout(resolve, 25));
    return { status: 200, body: raw };
  });
  const store = new TestSharedStore();
  const config = loadConfig({
    SPORTYBET_MIN_INTERVAL_MS: "0",
    SPORTYBET_CACHE_TTL_MS: "90000",
  });
  const firstClient = new SportyBetClient(config, store);
  const secondClient = new SportyBetClient(config, store);
  const [first, second] = await Promise.all([
    firstClient.getFixtures(),
    secondClient.getFixtures(),
  ]);
  assert.ok(first.length > 0);
  assert.deepEqual(second, first);
  assert.equal(calls.length, 1);
});

test("shared cooldown short-circuits subsequent upstream requests", async () => {
  mockFetch(() => ({
    status: 200,
    body: { bizCode: 5001, message: "Rate limit exceeded" },
  }));
  const store = new TestSharedStore();
  const config = loadConfig({ SPORTYBET_MIN_INTERVAL_MS: "0" });
  await assert.rejects(
    () => new SportyBetClient(config, store).getFixtures(),
    (err: SportyBetError) => err.code === "RATE_LIMITED",
  );
  await assert.rejects(
    () => new SportyBetClient(config, store).getFixtures(),
    (err: SportyBetError) => {
      assert.equal(err.code, "RATE_LIMITED");
      assert.match(err.message, /cooldown is active/i);
      assert.ok((err.retryAfterSeconds ?? 0) > 0);
      return true;
    },
  );
  assert.equal(calls.length, 1, "cooldown must prevent another outbound fetch");
  assert.ok(store.cooldowns.size > 0);
});

test("shared store failure falls back to in-memory limiter and upstream request", async () => {
  mockFetch(() => ({ status: 200, body: fixtureFile("fixtures.json") }));
  const store = new TestSharedStore();
  store.unavailable = true;
  const fixtures = await new SportyBetClient(
    loadConfig({ SPORTYBET_MIN_INTERVAL_MS: "0" }),
    store,
  ).getFixtures();
  assert.ok(fixtures.length > 0);
  assert.equal(calls.length, 1);
});

test("shared rate limiter rejects before making an upstream request", async () => {
  mockFetch(() => ({ status: 200, body: fixtureFile("fixtures.json") }));
  const store = new TestSharedStore();
  store.rateLimitAllowed = false;
  const client = new SportyBetClient(
    loadConfig({ SPORTYBET_MIN_INTERVAL_MS: "0" }),
    store,
  );
  await assert.rejects(
    () => client.getFixtures(),
    (err: SportyBetError) => {
      assert.equal(err.code, "RATE_LIMITED");
      assert.equal(err.retryAfterSeconds, 30);
      assert.match(err.action, /shared request window/);
      return true;
    },
  );
  assert.equal(calls.length, 0);
});

test("HTTP 429 maps to RATE_LIMITED with stage and Retry-After and is not retried", async () => {
  mockFetch(() => ({
    status: 429,
    body: { message: "slow down" },
    headers: { "Retry-After": "75" },
  }));
  const client = testClient();
  await assert.rejects(
    () => client.getFixtures({ stage: "validate_fetch" }),
    (err: SportyBetError) => {
      assert.equal(err.code, "RATE_LIMITED");
      assert.equal(err.stage, "validate_fetch");
      assert.equal(err.httpStatus, 429);
      assert.equal(err.retryAfterSeconds, 75);
      assert.match(err.action, /Wait 10-15 minutes/);
      return true;
    },
  );
  assert.equal(calls.length, 1);
});

test("application-level rate limit message maps to RATE_LIMITED without retry", async () => {
  mockFetch(() => ({
    status: 200,
    body: { bizCode: 5001, message: "rAtE LiMiT exceeded; try later" },
    headers: { "Retry-After": "120" },
  }));
  const client = testClient();
  await assert.rejects(
    () => client.getFixtures({ stage: "validate_fetch" }),
    (err: SportyBetError) => {
      assert.equal(err.code, "RATE_LIMITED");
      assert.equal(err.stage, "validate_fetch");
      assert.equal(err.httpStatus, 200);
      assert.equal(err.retryAfterSeconds, 120);
      assert.equal(
        err.upstreamResponseBody,
        JSON.stringify({
          bizCode: 5001,
          message: "rAtE LiMiT exceeded; try later",
        }),
      );
      return true;
    },
  );
  assert.equal(calls.length, 1);
});

test("booking with the reported selections reports a staged rate limit", async () => {
  mockFetch(() => ({
    status: 200,
    body: {
      bizCode: 5001,
      message:
        "Rate limit exceeded. Please try again later. Constantly refreshing will result in a longer timeout.",
    },
  }));
  const selections = [
    {
      eventId: "sr:match:77140682",
      marketId: "1",
      outcomeId: "3",
      odds: 1.03,
      specifier: null,
    },
    {
      eventId: "sr:match:77106898",
      marketId: "1",
      outcomeId: "1",
      odds: 1.1,
      specifier: null,
    },
    {
      eventId: "sr:match:74173386",
      marketId: "1",
      outcomeId: "1",
      odds: 1.06,
      specifier: null,
    },
    {
      eventId: "sr:match:74173388",
      marketId: "1",
      outcomeId: "1",
      odds: 1.21,
      specifier: null,
    },
    {
      eventId: "sr:match:74173416",
      marketId: "1",
      outcomeId: "1",
      odds: 1.24,
      specifier: null,
    },
  ];
  const client = testClient();
  await assert.rejects(
    () =>
      client.withBookingDeadline(() =>
        sportybetBookBet(client, { selections }),
      ),
    (err: SportyBetError) => {
      assert.equal(err.code, "RATE_LIMITED");
      assert.equal(err.stage, "validate_fetch");
      assert.equal(err.httpStatus, 200);
      assert.equal(
        err.message,
        "Rate limit exceeded. Please try again later. Constantly refreshing will result in a longer timeout.",
      );
      assert.match(err.action, /Wait 10-15 minutes/);
      assert.match(err.upstreamResponseBody ?? "", /Rate limit exceeded/);
      return true;
    },
  );
  assert.equal(
    calls.length,
    1,
    "validation rate limit must not trigger booking POST",
  );
});

test("HTTP error with a rate-limit message maps without retry", async () => {
  mockFetch(() => ({
    status: 503,
    body: { message: "Rate limit exceeded" },
  }));
  const client = testClient();
  await assert.rejects(
    () => client.getFixtures(),
    (err: SportyBetError) => {
      assert.equal(err.code, "RATE_LIMITED");
      assert.equal(err.httpStatus, 503);
      return true;
    },
  );
  assert.equal(calls.length, 1);
});

test("persistent HTTP 500 maps to SERVER_ERROR with useful message", async () => {
  mockFetch(() => ({ status: 500, body: { message: "upstream exploded" } }));
  const client = testClient();
  await assert.rejects(
    () => client.getFixtures(),
    (err: SportyBetError) => {
      assert.equal(err.code, "SERVER_ERROR");
      assert.match(err.message, /upstream exploded|500/);
      assert.ok(err.action && err.action.length > 0);
      return true;
    },
  );
});

test("fixture fetch retries are capped at two retries", async () => {
  mockFetch(() => ({ status: 500, body: { message: "upstream exploded" } }));
  const client = new SportyBetClient(
    loadConfig({
      SPORTYBET_MIN_INTERVAL_MS: "0",
      SPORTYBET_MAX_RETRIES: "8",
    }),
  );
  await assert.rejects(
    () => client.getFixtures(),
    (err: SportyBetError) => err.code === "SERVER_ERROR",
  );
  assert.equal(calls.length, 3, "one initial attempt plus at most two retries");
});

test("HTTP 400 maps to BAD_REQUEST", async () => {
  mockFetch(() => ({ status: 400, body: { message: "bad params" } }));
  const client = testClient();
  await assert.rejects(
    () => client.getFixtures(),
    (err: SportyBetError) => err.code === "BAD_REQUEST",
  );
});

test("HTTP 401 / 403 / 404 map to dedicated codes", async () => {
  for (const [status, code] of [
    [401, "UNAUTHORIZED"],
    [403, "FORBIDDEN"],
    [404, "NOT_FOUND"],
  ] as const) {
    mockFetch(() => ({ status, body: {} }));
    const client = testClient();
    await assert.rejects(
      () => client.getFixtures(),
      (err: SportyBetError) => err.code === code,
    );
  }
});

test("timeout maps to TIMEOUT after retries", async () => {
  globalThis.fetch = (async () => {
    throw Object.assign(new Error("This operation was aborted"), {
      name: "AbortError",
    });
  }) as typeof fetch;
  const client = testClient();
  await assert.rejects(
    () => client.getFixtures(),
    (err: SportyBetError) => err.code === "TIMEOUT",
  );
});

test("network error maps to NETWORK", async () => {
  globalThis.fetch = (async () => {
    throw new TypeError("fetch failed");
  }) as typeof fetch;
  const client = testClient();
  await assert.rejects(
    () => client.getFixtures(),
    (err: SportyBetError) => err.code === "NETWORK",
  );
});

test("malformed JSON response maps to MALFORMED_RESPONSE", async () => {
  mockFetch(() => ({ status: 200, body: "<html>not json</html>" }));
  const client = testClient();
  await assert.rejects(
    () => client.getFixtures(),
    (err: SportyBetError) => err.code === "MALFORMED_RESPONSE",
  );
});

test("upstream bizCode rejection includes validation stage and response diagnostics", async () => {
  mockFetch(() => ({
    status: 200,
    body: { bizCode: 5001, message: "event not open" },
  }));
  const client = testClient();
  await assert.rejects(
    () => client.getFixtures({ stage: "validate_fetch" }),
    (err: SportyBetError) => {
      assert.equal(err.code, "UPSTREAM");
      assert.match(err.message, /event not open/);
      assert.equal(err.stage, "validate_fetch");
      assert.equal(err.httpStatus, 200);
      assert.match(err.upstreamResponseBody ?? "", /event not open/);
      assert.match(err.action, /Check the selected event/);
      return true;
    },
  );
});
