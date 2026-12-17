import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { SportyBetClient, SportyBetError } from "../src/client.js";
import { loadConfig } from "../src/config.js";

const fixtureFile = (name: string) => JSON.parse(readFileSync(resolve(import.meta.dirname, "fixtures", name), "utf8"));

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

function mockFetch(handler: (call: FetchCall) => { status: number; body: unknown; headers?: HeadersInit }) {
  calls.length = 0;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(url), init };
    calls.push(call);
    const { status, body, headers } = handler(call);
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: new Headers(headers),
      text: async () => (body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body)),
    } as unknown as Response;
  }) as typeof fetch;
}

test("successful fixture fetch normalizes and caches-free returns data", async () => {
  mockFetch(() => ({ status: 200, body: fixtureFile("fixtures.json") }));
  const client = testClient();
  const fixtures = await client.getFixtures();
  assert.ok(fixtures.length > 0);
  assert.ok(calls.some((c) => c.url.includes("pcUpcomingEvents")));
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
  assert.equal(calls.length, 1, "should stop after the page containing every requested event");
});

test("HTTP 429 maps to RATE_LIMITED with stage and Retry-After and is not retried", async () => {
  mockFetch(() => ({ status: 429, body: { message: "slow down" }, headers: { "Retry-After": "75" } }));
  const client = testClient();
  await assert.rejects(() => client.getFixtures({ stage: "validate_fetch" }), (err: SportyBetError) => {
    assert.equal(err.code, "RATE_LIMITED");
    assert.equal(err.stage, "validate_fetch");
    assert.equal(err.httpStatus, 429);
    assert.equal(err.retryAfterSeconds, 75);
    assert.match(err.action, /Wait 10-15 minutes/);
    return true;
  });
  assert.equal(calls.length, 1);
});

test("application-level rate limit message maps to RATE_LIMITED without retry", async () => {
  mockFetch(() => ({
    status: 200,
    body: { bizCode: 5001, message: "rAtE LiMiT exceeded; try later" },
    headers: { "Retry-After": "120" },
  }));
  const client = testClient();
  await assert.rejects(() => client.getFixtures({ stage: "validate_fetch" }), (err: SportyBetError) => {
    assert.equal(err.code, "RATE_LIMITED");
    assert.equal(err.stage, "validate_fetch");
    assert.equal(err.httpStatus, 200);
    assert.equal(err.retryAfterSeconds, 120);
    assert.equal(err.upstreamResponseBody, JSON.stringify({
      bizCode: 5001,
      message: "rAtE LiMiT exceeded; try later",
    }));
    return true;
  });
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

test("HTTP 400 maps to BAD_REQUEST", async () => {
  mockFetch(() => ({ status: 400, body: { message: "bad params" } }));
  const client = testClient();
  await assert.rejects(
    () => client.getFixtures(),
    (err: SportyBetError) => err.code === "BAD_REQUEST",
  );
});

test("HTTP 401 / 403 / 404 map to dedicated codes", async () => {
  for (const [status, code] of [[401, "UNAUTHORIZED"], [403, "FORBIDDEN"], [404, "NOT_FOUND"]] as const) {
    mockFetch(() => ({ status, body: {} }));
    const client = testClient();
    await assert.rejects(() => client.getFixtures(), (err: SportyBetError) => err.code === code);
  }
});

test("timeout maps to TIMEOUT after retries", async () => {
  globalThis.fetch = (async () => {
    throw Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
  }) as typeof fetch;
  const client = testClient();
  await assert.rejects(() => client.getFixtures(), (err: SportyBetError) => err.code === "TIMEOUT");
});

test("network error maps to NETWORK", async () => {
  globalThis.fetch = (async () => {
    throw new TypeError("fetch failed");
  }) as typeof fetch;
  const client = testClient();
  await assert.rejects(() => client.getFixtures(), (err: SportyBetError) => err.code === "NETWORK");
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
  mockFetch(() => ({ status: 200, body: { bizCode: 5001, message: "event not open" } }));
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
