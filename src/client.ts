/**
 * SportyBetClient — HTTP layer for the SportyBet web API.
 *
 * Source: SportyBet's own public web API (the same endpoints the sportybet.com
 * website and mobile apps use). NOT an official developer API — undocumented
 * and subject to change. See README "API source".
 *
 * Safety:
 *  - Only reads fixtures/markets/odds.
 *  - Only creates shareable booking codes via POST /orders/share, which is an
 *    anonymous, non-staking operation. This class has NO code path that
 *    places, submits, or stakes a wager.
 *  - Polite rate limiting (shared window + local concurrency cap), bounded
 *    exponential backoff for fixture fetches, request timeouts, short TTL caching.
 *  - Never auto-retries the booking POST.
 */
import { loadConfig, type AppConfig } from "./config.js";
import { logger } from "./logger.js";
import { safeResponseBody } from "./diagnostics.js";
import { randomUUID } from "node:crypto";
import { flattenFixtures, normalizeBooking } from "./normalizers.js";
import type { RawBookingResponse, RawUpcomingResponse } from "./rawTypes.js";
import type {
  SportyBetBooking,
  SportyBetFixture,
  SportyBetSelection,
} from "./types.js";
import { DEFAULT_MARKET_IDS } from "./marketCatalogue.js";
import { createSharedStore, type SharedStore } from "./sharedStore.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class SportyBetError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly action: string,
    public readonly stage: SportyBetStage,
    public readonly retryable = false,
    public readonly httpStatus?: number,
    public readonly upstreamResponseBody?: string,
    public readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "SportyBetError";
  }
}

export type SportyBetStage =
  | "fixtures_fetch"
  | "markets_fetch"
  | "odds_fetch"
  | "validate_fetch"
  | "booking_post"
  | "booking_status_fetch";

export interface FixturesRequest {
  marketIds?: string[];
  timelineHours?: number;
  pageSize?: number;
  maxPages?: number;
  stage?: SportyBetStage;
  eventIds?: string[];
}

const SPORT_ID = "sr:sport:1";
const MAX_PAGE_SIZE = 100;
const MAX_PAGES = 5;
const DEFAULT_TIMELINE_HOURS = 720;
const MAX_FETCH_RETRY_ATTEMPTS = 3;
const MAX_FETCH_RETRY_BUDGET_MS = 22_000;
const MAX_BOOKING_BUDGET_MS = 26_000;
const FIXTURE_LOCK_TTL_MS = 25_000;
const inFlightFixturePages = new Map<string, Promise<SportyBetFixture[]>>();

export class SportyBetClient {
  private lastRequestAt = 0;
  private inflight = 0;
  private readonly cache = new Map<
    string,
    { at: number; fixtures: SportyBetFixture[] }
  >();
  private storeOperational = true;
  private memoryCooldownUntil = 0;
  private bookingDeadline: number | null = null;

  constructor(
    private readonly cfg: AppConfig = loadConfig(),
    private readonly sharedStore: SharedStore | null = createSharedStore(),
  ) {}

  private get baseUrl(): string {
    return `${this.cfg.apiBaseUrl}/api/${this.cfg.region}`;
  }

  async withBookingDeadline<T>(operation: () => Promise<T>): Promise<T> {
    const previousDeadline = this.bookingDeadline;
    this.bookingDeadline = Math.min(
      previousDeadline ?? Number.POSITIVE_INFINITY,
      Date.now() + MAX_BOOKING_BUDGET_MS,
    );
    try {
      return await operation();
    } finally {
      this.bookingDeadline = previousDeadline;
    }
  }

  private headers(): Record<string, string> {
    const origin = new URL(this.cfg.apiBaseUrl).origin;
    const h: Record<string, string> = {
      Accept: "application/json",
      "Content-Type": "application/json",
      "Current-Country": this.cfg.region.toUpperCase(),
      Origin: origin,
      Referer: `${origin}/`,
      "User-Agent": "SportyBet-MCP/1.0.0",
    };
    return h;
  }

  /** Token-bucket style pacing: min interval between requests + concurrency cap. */
  private async acquireSlot(stage: SportyBetStage): Promise<void> {
    for (;;) {
      const wait =
        this.lastRequestAt + this.cfg.minRequestIntervalMs - Date.now();
      if (this.inflight < this.cfg.maxConcurrentRequests && wait <= 0) {
        this.lastRequestAt = Date.now();
        this.inflight++;
        if (this.sharedStore && this.storeOperational) {
          try {
            const result = await this.sharedStore.takeRateLimitSlot(
              this.rateLimitKey,
              this.cfg.sharedRateLimitMax,
              this.cfg.sharedRateLimitWindowSeconds,
            );
            if (!result.allowed) {
              this.releaseSlot();
              throw new SportyBetError(
                "RATE_LIMITED",
                "The shared SportyBet request budget is exhausted.",
                "Wait for the shared request window to reset before retrying.",
                stage,
                false,
                undefined,
                undefined,
                result.retryAfterSeconds,
              );
            }
          } catch (error) {
            if (error instanceof SportyBetError) throw error;
            this.disableSharedStore("rate limiter");
          }
        }
        return;
      }
      await sleep(Math.max(wait, 25));
    }
  }

  private get rateLimitKey(): string {
    return `sportybet:v1:rate:${this.cfg.region}:${this.cfg.egressIpBucket}`;
  }

  private get cooldownKey(): string {
    return `sportybet:v1:cooldown:${this.cfg.region}:${this.cfg.egressIpBucket}`;
  }

  private disableSharedStore(operation: string): void {
    if (!this.storeOperational) return;
    this.storeOperational = false;
    logger.warn({
      message: `Shared store ${operation} failed; falling back to in-memory behavior.`,
      errorCode: "SHARED_STORE_UNAVAILABLE",
    });
  }

  private async assertNotCoolingDown(stage: SportyBetStage): Promise<void> {
    let until = this.memoryCooldownUntil;
    if (this.sharedStore && this.storeOperational) {
      try {
        until = Math.max(
          until,
          (await this.sharedStore.getCooldown(this.cooldownKey)) ?? 0,
        );
      } catch {
        this.disableSharedStore("cooldown lookup");
      }
    }
    const remaining = Math.ceil((until - Date.now()) / 1000);
    if (remaining > 0) {
      throw this.rateLimitError(
        "SportyBet throttling cooldown is active.",
        stage,
        undefined,
        "",
        remaining,
      );
    }
  }

  private async recordRateLimit(error: SportyBetError): Promise<void> {
    if (error.code !== "RATE_LIMITED") return;
    const cooldownSeconds = Math.max(1, error.retryAfterSeconds ?? 600);
    const until = Date.now() + cooldownSeconds * 1000;
    this.memoryCooldownUntil = Math.max(this.memoryCooldownUntil, until);
    if (this.sharedStore && this.storeOperational) {
      try {
        await this.sharedStore.setCooldown(this.cooldownKey, until);
      } catch {
        this.disableSharedStore("cooldown write");
      }
    }
  }

  private releaseSlot(): void {
    this.inflight--;
  }

  private async request<T>(
    path: string,
    stage: SportyBetStage,
    init: RequestInit & { retry?: boolean } = {},
  ): Promise<T> {
    const { retry = true, ...rest } = init;
    const url = `${this.baseUrl}${path}`;
    const configuredTimeoutMs = this.cfg.timeoutMs;
    const canRetryStage =
      stage === "fixtures_fetch" ||
      stage === "markets_fetch" ||
      stage === "odds_fetch" ||
      stage === "validate_fetch";
    const retryAllowed = retry && canRetryStage;
    let attempts = 0;
    const maxAttempts = retryAllowed
      ? Math.min(MAX_FETCH_RETRY_ATTEMPTS, Math.max(1, this.cfg.maxRetries + 1))
      : 1;
    const requestDeadline =
      Date.now() +
      (retryAllowed ? MAX_FETCH_RETRY_BUDGET_MS : configuredTimeoutMs);
    const deadline = Math.min(
      requestDeadline,
      this.bookingDeadline ?? Number.POSITIVE_INFINITY,
    );

    for (;;) {
      attempts++;
      const remainingBudgetMs = deadline - Date.now();
      if (remainingBudgetMs <= 0) {
        throw new SportyBetError(
          "TIMEOUT",
          "SportyBet fixture request exceeded the retry time budget.",
          "Wait before retrying; the upstream request budget was exhausted.",
          stage,
          true,
        );
      }
      await this.assertNotCoolingDown(stage);
      await this.acquireSlot(stage);
      const timeoutMs = Math.min(configuredTimeoutMs, deadline - Date.now());
      if (timeoutMs <= 0) {
        this.releaseSlot();
        throw new SportyBetError(
          "TIMEOUT",
          "SportyBet fixture request exceeded the retry time budget.",
          "Wait before retrying; the upstream request budget was exhausted.",
          stage,
          true,
        );
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const started = Date.now();
      try {
        const res = await fetch(url, {
          ...rest,
          headers: this.headers(),
          signal: controller.signal,
        });
        const text = await res.text();
        const responseBody = safeResponseBody(text);
        const latencyMs = Date.now() - started;

        let body: unknown = null;
        try {
          body = text ? JSON.parse(text) : null;
        } catch {
          body = null;
        }

        if (!res.ok) {
          const status = res.status;
          const retryAfterSeconds = this.retryAfterSeconds(
            res.headers.get("retry-after"),
          );
          const message = this.messageFrom(body);
          if (status === 429 || (message && /rate limit/i.test(message))) {
            const error =
              status === 429
                ? this.httpError(
                    status,
                    body,
                    stage,
                    responseBody,
                    retryAfterSeconds,
                  )
                : this.rateLimitError(
                    message ?? "SportyBet rate limit reached.",
                    stage,
                    status,
                    responseBody,
                    retryAfterSeconds,
                  );
            await this.recordRateLimit(error);
            throw error;
          }
          logger.warn({
            request: rest.method ?? "GET",
            status,
            latencyMs,
            retry: attempts < maxAttempts,
          });
          const retryable = status === 429 || status >= 500;
          if (retryable && attempts < maxAttempts) {
            await this.backoff(attempts, status);
            continue;
          }
          throw this.httpError(
            status,
            body,
            stage,
            responseBody,
            retryAfterSeconds,
          );
        }

        logger.debug({
          request: rest.method ?? "GET",
          status: res.status,
          latencyMs,
        });
        if (body === null) {
          const errMsg = `SportyBet returned an empty or unparseable response (HTTP ${res.status}).`;
          if (retry && attempts < maxAttempts) {
            logger.warn({ message: errMsg, retry: true, latencyMs });
            await this.backoff(attempts, res.status);
            continue;
          }
          throw new SportyBetError(
            "MALFORMED_RESPONSE",
            errMsg,
            "Try again later; the upstream API may be misbehaving.",
            stage,
            true,
            res.status,
            responseBody,
          );
        }
        const upstreamMessage = this.messageFrom(body);
        if (upstreamMessage && /rate limit/i.test(upstreamMessage)) {
          const error = this.rateLimitError(
            upstreamMessage,
            stage,
            res.status,
            responseBody,
            this.retryAfterSeconds(res.headers.get("retry-after")),
          );
          await this.recordRateLimit(error);
          throw error;
        }
        return body as T;
      } catch (err) {
        const latencyMs = Date.now() - started;
        if (err instanceof SportyBetError) throw err;
        if (err instanceof Error && err.name === "AbortError") {
          if (attempts < maxAttempts) {
            logger.warn({
              message: `request timed out after ${timeoutMs}ms`,
              retry: true,
              latencyMs,
            });
            await this.backoff(attempts, 0);
            continue;
          }
          throw new SportyBetError(
            "TIMEOUT",
            `SportyBet request timed out after ${timeoutMs}ms.`,
            "Check your network connection and try again.",
            stage,
            true,
          );
        }
        const networkError = err instanceof Error ? err.message : String(err);
        if (attempts < maxAttempts) {
          logger.warn({
            message: `network error: ${networkError}`,
            retry: true,
            latencyMs,
          });
          await this.backoff(attempts, 0);
          continue;
        }
        throw new SportyBetError(
          "NETWORK",
          `Could not reach SportyBet: ${networkError}`,
          "Check your network connection and try again.",
          stage,
          true,
        );
      } finally {
        clearTimeout(timer);
        this.releaseSlot();
      }
    }
  }

  private async backoff(attempt: number, status: number): Promise<void> {
    const base = 500 * 2 ** (attempt - 1);
    const jitter = Math.floor(Math.random() * 200);
    const wait = status === 429 ? base * 2 : base;
    logger.debug({
      message: `backing off ${wait + jitter}ms (attempt ${attempt})`,
    });
    await sleep(wait + jitter);
  }

  private retryAfterSeconds(value: string | null): number | undefined {
    if (!value) return undefined;
    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds);
    const date = Date.parse(value);
    return Number.isFinite(date)
      ? Math.max(0, Math.ceil((date - Date.now()) / 1000))
      : undefined;
  }

  private httpError(
    status: number,
    body: unknown,
    stage: SportyBetStage,
    responseBody: string,
    retryAfterSeconds?: number,
  ): SportyBetError {
    const message = this.messageFrom(body);
    switch (status) {
      case 400:
        return new SportyBetError(
          "BAD_REQUEST",
          message ?? "SportyBet rejected the request (HTTP 400).",
          "Check the request parameters and retry.",
          stage,
          false,
          status,
          responseBody,
        );
      case 401:
        return new SportyBetError(
          "UNAUTHORIZED",
          message ?? "SportyBet requires authentication (HTTP 401).",
          "No credentials are configured for this server; check whether the endpoint now requires a key.",
          stage,
          false,
          status,
          responseBody,
        );
      case 403:
        return new SportyBetError(
          "FORBIDDEN",
          message ?? "SportyBet refused the request (HTTP 403).",
          "The endpoint may have changed or the region is blocked.",
          stage,
          false,
          status,
          responseBody,
        );
      case 404:
        return new SportyBetError(
          "NOT_FOUND",
          message ?? "SportyBet endpoint not found (HTTP 404).",
          "The API path may have changed; see README 'API source'.",
          stage,
          false,
          status,
          responseBody,
        );
      case 429:
        return this.rateLimitError(
          message ?? "SportyBet rate limit reached (HTTP 429).",
          stage,
          status,
          responseBody,
          retryAfterSeconds,
        );
      default:
        return new SportyBetError(
          "SERVER_ERROR",
          message ?? `SportyBet returned HTTP ${status}.`,
          "Retry later; if it persists the upstream API may be down.",
          stage,
          true,
          status,
          responseBody,
        );
    }
  }

  private rateLimitError(
    message: string,
    stage: SportyBetStage,
    httpStatus?: number,
    responseBody = "",
    retryAfterSeconds?: number,
    action = "SportyBet is throttling requests. Wait 10-15 minutes before retrying. Do not retry immediately; repeated attempts extend the block.",
  ): SportyBetError {
    return new SportyBetError(
      "RATE_LIMITED",
      message,
      action,
      stage,
      false,
      httpStatus,
      responseBody,
      retryAfterSeconds,
    );
  }

  private messageFrom(body: unknown): string | null {
    if (body && typeof body === "object") {
      const b = body as Record<string, unknown>;
      if (typeof b.message === "string") return b.message;
      if (typeof b.error === "string") return b.error;
    }
    return null;
  }

  private bizError(
    body: unknown,
    stage: SportyBetStage,
    httpStatus = 200,
    responseBody = safeResponseBody(JSON.stringify(body)),
  ): SportyBetError | null {
    if (body && typeof body === "object") {
      const b = body as Record<string, unknown>;
      const bizCode = Number(b.bizCode);
      if (bizCode && bizCode !== 10000) {
        const msg =
          typeof b.message === "string" ? b.message : `bizCode ${bizCode}`;
        if (/rate limit/i.test(msg)) {
          return this.rateLimitError(msg, stage, httpStatus, responseBody);
        }
        return new SportyBetError(
          "UPSTREAM",
          `SportyBet rejected the request: ${msg}`,
          "Check the selected event and market, then retry later if the upstream service continues to reject the request.",
          stage,
          false,
          httpStatus,
          responseBody,
        );
      }
    }
    return null;
  }

  private cacheKey(
    marketIds: string[],
    page: number,
    pageSize: number,
    timelineHours: number,
  ): string {
    const markets = [...marketIds].sort().join(",");
    return `sportybet:v1:fixtures:${this.cfg.region}:${markets}:${pageSize}:${timelineHours}:${page}`;
  }

  private async cacheGet(key: string): Promise<SportyBetFixture[] | null> {
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at <= this.cfg.cacheTtlMs) return hit.fixtures;
    if (hit) this.cache.delete(key);

    if (
      this.cfg.cacheTtlMs <= 0 ||
      !this.sharedStore ||
      !this.storeOperational
    ) {
      return null;
    }
    try {
      const fixtures = await this.sharedStore.getFixturePage(key);
      if (fixtures) this.cache.set(key, { at: Date.now(), fixtures });
      return fixtures;
    } catch {
      this.disableSharedStore("fixture cache read");
      return null;
    }
  }

  private async cacheSet(
    key: string,
    fixtures: SportyBetFixture[],
  ): Promise<void> {
    this.cache.set(key, { at: Date.now(), fixtures });
    if (this.cfg.cacheTtlMs <= 0 || !this.sharedStore || !this.storeOperational)
      return;
    try {
      await this.sharedStore.setFixturePage(
        key,
        fixtures,
        Math.ceil(this.cfg.cacheTtlMs / 1000),
      );
    } catch {
      this.disableSharedStore("fixture cache write");
    }
  }

  private async getFixturePage(
    marketIds: string[],
    page: number,
    pageSize: number,
    timelineHours: number,
    stage: SportyBetStage,
  ): Promise<SportyBetFixture[]> {
    const key = this.cacheKey(marketIds, page, pageSize, timelineHours);
    const existing = inFlightFixturePages.get(key);
    if (existing) return existing;

    const pending = (async () => {
      const cached = await this.cacheGet(key);
      if (cached) return cached;

      const lockKey = `sportybet:v1:fixture-lock:${key}`;
      const lockToken = randomUUID();
      let ownsLock = false;
      if (this.sharedStore && this.storeOperational) {
        const waitDeadline = Date.now() + MAX_FETCH_RETRY_BUDGET_MS;
        while (!ownsLock && this.storeOperational) {
          try {
            ownsLock = await this.sharedStore.acquireFixturePageLock(
              lockKey,
              lockToken,
              FIXTURE_LOCK_TTL_MS,
            );
          } catch {
            this.disableSharedStore("fixture lock acquisition");
            break;
          }
          if (ownsLock) break;

          const sharedCached = await this.cacheGet(key);
          if (sharedCached) return sharedCached;
          if (!this.storeOperational) break;
          if (Date.now() >= waitDeadline) {
            throw new SportyBetError(
              "TIMEOUT",
              "Timed out waiting for a shared fixture fetch to complete.",
              "Wait before retrying; the shared fixture request is still in progress.",
              stage,
              true,
            );
          }
          await sleep(150);
        }
      }

      try {
        const params = new URLSearchParams({
          sportId: SPORT_ID,
          marketId: marketIds.join(","),
          pageSize: String(pageSize),
          pageNum: String(page),
          todayGames: "false",
          timeline: String(timelineHours),
          _t: String(Date.now()),
        });
        const raw = await this.request<RawUpcomingResponse>(
          `/factsCenter/pcUpcomingEvents?${params.toString()}`,
          stage,
        );
        const bizError = this.bizError(raw, stage);
        if (bizError) throw bizError;
        const fixtures = flattenFixtures(raw.data?.tournaments);
        await this.cacheSet(key, fixtures);
        return fixtures;
      } finally {
        if (ownsLock && this.sharedStore && this.storeOperational) {
          try {
            await this.sharedStore.releaseFixturePageLock(lockKey, lockToken);
          } catch {
            this.disableSharedStore("fixture lock release");
          }
        }
      }
    })();

    inFlightFixturePages.set(key, pending);
    try {
      return await pending;
    } finally {
      if (inFlightFixturePages.get(key) === pending) {
        inFlightFixturePages.delete(key);
      }
    }
  }

  /**
   * Fetch upcoming football fixtures, walking pages until the limit.
   * timelineHours controls how far ahead the catalogue reaches (hours).
   */
  async getFixtures(req: FixturesRequest = {}): Promise<SportyBetFixture[]> {
    const marketIds = req.marketIds?.length
      ? [...new Set(req.marketIds)]
      : DEFAULT_MARKET_IDS;
    const timelineHours = Math.max(
      12,
      Math.min(req.timelineHours ?? DEFAULT_TIMELINE_HOURS, 720),
    );
    const pageSize = Math.min(
      Math.max(req.pageSize ?? MAX_PAGE_SIZE, 1),
      MAX_PAGE_SIZE,
    );
    const maxPages = Math.min(req.maxPages ?? MAX_PAGES, 20);
    const requiredEventIds = req.eventIds ? new Set(req.eventIds) : undefined;
    const all: SportyBetFixture[] = [];
    const stage = req.stage ?? "fixtures_fetch";

    for (let page = 1; page <= maxPages; page++) {
      const fixtures = await this.getFixturePage(
        marketIds,
        page,
        pageSize,
        timelineHours,
        stage,
      );
      all.push(...fixtures);
      if (requiredEventIds) {
        for (const fixture of fixtures)
          requiredEventIds.delete(fixture.eventId);
        if (requiredEventIds.size === 0) break;
      }
      if (fixtures.length === 0 || fixtures.length < pageSize) break;
    }
    return all;
  }

  /** Find a specific event by id. Returns null when the event is not in the upcoming catalogue. */
  async findEvent(
    eventId: string,
    marketIds?: string[],
    stage: SportyBetStage = "markets_fetch",
  ): Promise<SportyBetFixture | null> {
    const all = await this.getFixtures({ marketIds, stage });
    return all.find((f) => f.eventId === eventId) ?? null;
  }

  /**
   * Create a shareable SportyBet booking code for the given selections.
   * This is an anonymous, NON-STAKING operation: it returns a share code but
   * does not place, submit, or stake any wager. POST is never auto-retried.
   */
  async createBooking(
    selections: SportyBetSelection[],
  ): Promise<SportyBetBooking> {
    if (!selections.length) {
      throw new SportyBetError(
        "EMPTY_SELECTION",
        "No selections provided.",
        "Provide at least one selection.",
        "booking_post",
      );
    }
    const payload = {
      selections: selections.map((s) => ({
        eventId: s.eventId,
        marketId: s.marketId,
        specifier: s.specifier ?? null,
        outcomeId: s.outcomeId,
      })),
    };
    const raw = await this.request<RawBookingResponse>(
      "/orders/share",
      "booking_post",
      {
        method: "POST",
        body: JSON.stringify(payload),
        retry: false,
      },
    );
    const bizError = this.bizError(raw, "booking_post");
    if (bizError) throw bizError;
    if (!raw.data?.shareCode) {
      throw new SportyBetError(
        "NO_BOOKING_CODE",
        "SportyBet did not return a booking code.",
        "The selections may have changed (odds moved or market closed). Refresh and rebuild.",
        "booking_post",
      );
    }
    return normalizeBooking(raw.data);
  }

  /** Read an existing booking code. Read-only — never modifies a wager. */
  async getBooking(code: string): Promise<SportyBetBooking> {
    const clean = code.trim().toUpperCase();
    if (!/^[A-Z0-9]{4,12}$/.test(clean)) {
      throw new SportyBetError(
        "INVALID_BOOKING_CODE",
        `"${code}" does not look like a SportyBet booking code.`,
        "Booking codes are 4-12 uppercase letters/digits.",
        "booking_status_fetch",
      );
    }
    const raw = await this.request<RawBookingResponse>(
      `/orders/share/${encodeURIComponent(clean)}`,
      "booking_status_fetch",
    );
    const bizError = this.bizError(raw, "booking_status_fetch");
    if (bizError) throw bizError;
    if (!raw.data?.shareCode) {
      throw new SportyBetError(
        "BOOKING_NOT_FOUND",
        `Booking code ${clean} was not found or has expired.`,
        "Re-create the booking code or check the code spelling.",
        "booking_status_fetch",
      );
    }
    return normalizeBooking(raw.data);
  }
}
