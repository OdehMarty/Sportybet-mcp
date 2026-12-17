import { Redis } from "@upstash/redis";
import { logger } from "./logger.js";
import type { SportyBetFixture } from "./types.js";

export interface SharedRateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

export interface SharedStore {
  getFixturePage(key: string): Promise<SportyBetFixture[] | null>;
  setFixturePage(
    key: string,
    fixtures: SportyBetFixture[],
    ttlSeconds: number,
  ): Promise<void>;
  acquireFixturePageLock(
    key: string,
    token: string,
    ttlMs: number,
  ): Promise<boolean>;
  releaseFixturePageLock(key: string, token: string): Promise<void>;
  getCooldown(key: string): Promise<number | null>;
  setCooldown(key: string, until: number): Promise<void>;
  takeRateLimitSlot(
    key: string,
    maxRequests: number,
    windowSeconds: number,
  ): Promise<SharedRateLimitResult>;
}

const RATE_LIMIT_SCRIPT = `
local now = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local maxRequests = tonumber(ARGV[3])
local member = ARGV[4]
redis.call("ZREMRANGEBYSCORE", KEYS[1], 0, now - windowMs)
local count = redis.call("ZCARD", KEYS[1])
if count >= maxRequests then
  local first = redis.call("ZRANGE", KEYS[1], 0, 0, "WITHSCORES")
  local retryAfter = math.max(1, math.ceil((tonumber(first[2]) + windowMs - now) / 1000))
  return {0, retryAfter}
end
redis.call("ZADD", KEYS[1], now, member)
redis.call("PEXPIRE", KEYS[1], windowMs)
return {1, 0}
`;

const COOLDOWN_SCRIPT = `
local current = tonumber(redis.call("GET", KEYS[1]) or "0")
local requested = tonumber(ARGV[1])
local expiresAt = math.max(current, requested)
local ttl = math.max(1, expiresAt - tonumber(ARGV[2]))
redis.call("SET", KEYS[1], expiresAt, "PX", ttl)
return expiresAt
`;

const RELEASE_LOCK_SCRIPT = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

class UpstashSharedStore implements SharedStore {
  constructor(private readonly redis: Redis) {}

  async getFixturePage(key: string): Promise<SportyBetFixture[] | null> {
    const fixtures = await this.redis.get<SportyBetFixture[]>(key);
    return Array.isArray(fixtures) ? fixtures : null;
  }

  async setFixturePage(
    key: string,
    fixtures: SportyBetFixture[],
    ttlSeconds: number,
  ): Promise<void> {
    await this.redis.set(key, fixtures, { ex: Math.max(1, ttlSeconds) });
  }

  async acquireFixturePageLock(
    key: string,
    token: string,
    ttlMs: number,
  ): Promise<boolean> {
    return (
      (await this.redis.set(key, token, {
        nx: true,
        px: Math.max(1, ttlMs),
      })) === "OK"
    );
  }

  async releaseFixturePageLock(key: string, token: string): Promise<void> {
    await this.redis.eval<[string], unknown>(
      RELEASE_LOCK_SCRIPT,
      [key],
      [token],
    );
  }

  async getCooldown(key: string): Promise<number | null> {
    const until = await this.redis.get<number>(key);
    return typeof until === "number" && Number.isFinite(until) ? until : null;
  }

  async setCooldown(key: string, until: number): Promise<void> {
    await this.redis.eval<[string, string], unknown>(
      COOLDOWN_SCRIPT,
      [key],
      [String(until), String(Date.now())],
    );
  }

  async takeRateLimitSlot(
    key: string,
    maxRequests: number,
    windowSeconds: number,
  ): Promise<SharedRateLimitResult> {
    const now = Date.now();
    const result = await this.redis.eval<
      [string, string, string, string],
      unknown
    >(
      RATE_LIMIT_SCRIPT,
      [key],
      [
        String(now),
        String(windowSeconds * 1000),
        String(maxRequests),
        `${now}:${Math.random().toString(36).slice(2)}`,
      ],
    );
    if (!Array.isArray(result) || result.length < 2) {
      throw new Error("Unexpected shared rate limiter response.");
    }
    return {
      allowed: Number(result[0]) === 1,
      retryAfterSeconds: Number(result[1]),
    };
  }
}

export function createSharedStore(
  env: NodeJS.ProcessEnv = process.env,
): SharedStore | null {
  const url = env.UPSTASH_REDIS_REST_URL?.trim();
  const token = env.UPSTASH_REDIS_REST_TOKEN?.trim();
  if (!url && !token) return null;
  if (!url || !token) {
    logger.warn({
      message:
        "Upstash Redis is partially configured; using in-memory cache and rate limiting.",
      errorCode: "SHARED_STORE_CONFIG",
    });
    return null;
  }
  return new UpstashSharedStore(
    new Redis({ url, token, signal: () => AbortSignal.timeout(1_000) }),
  );
}
