import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type { CursorSettings } from "../settings.ts";
import { CURSOR_USAGE_WINDOWS } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import { DEFAULT_CURSOR_API_ENDPOINT, exchangeCursorApiKey } from "./apiKey.ts";

const TOKEN_CACHE_TTL_MS = 5 * 60_000;
const TOKEN_CACHE_MAX_ENTRIES = 64;
const NO_REDIRECT: RequestInit = { redirect: "error" };
const textEncoder = new TextEncoder();

interface CachedExchangeToken {
  readonly accessToken: string;
  readonly cachedAtMs: number;
  readonly expiresAtMs: number;
}

const exchangeTokenCache = new Map<string, CachedExchangeToken>();

export function clearCursorExchangeTokenCache(): void {
  exchangeTokenCache.clear();
}

const sha256Hex = (value: string) =>
  Effect.promise(() => crypto.subtle.digest("SHA-256", textEncoder.encode(value))).pipe(
    Effect.map((digest) => Hex.encode(new Uint8Array(digest))),
  );

function getCachedExchangeToken(keyHash: string, nowMs: number): string | undefined {
  const cached = exchangeTokenCache.get(keyHash);
  if (cached === undefined) return undefined;
  if (nowMs < cached.cachedAtMs || nowMs >= cached.expiresAtMs) {
    exchangeTokenCache.delete(keyHash);
    return undefined;
  }
  return cached.accessToken;
}

function setCachedExchangeToken(keyHash: string, accessToken: string, nowMs: number): void {
  exchangeTokenCache.delete(keyHash);
  for (const [candidate, entry] of exchangeTokenCache) {
    if (nowMs < entry.cachedAtMs || nowMs >= entry.expiresAtMs) {
      exchangeTokenCache.delete(candidate);
    }
  }
  while (exchangeTokenCache.size >= TOKEN_CACHE_MAX_ENTRIES) {
    const oldest = exchangeTokenCache.keys().next().value;
    if (oldest === undefined) break;
    exchangeTokenCache.delete(oldest);
  }
  exchangeTokenCache.set(keyHash, {
    accessToken,
    cachedAtMs: nowMs,
    expiresAtMs: nowMs + TOKEN_CACHE_TTL_MS,
  });
}

const CursorUsageResponse = Schema.Struct({
  billingCycleStart: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
  billingCycleEnd: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
  planUsage: Schema.optional(
    Schema.Struct({
      totalPercentUsed: Schema.optional(Schema.Number),
      autoPercentUsed: Schema.optional(Schema.Number),
      apiPercentUsed: Schema.optional(Schema.Number),
    }),
  ),
});

/** Cursor's dashboard percentages include bonus usage; spend / limit does not. */
export function cursorUsageResponseToLimits(
  response: typeof CursorUsageResponse.Type,
  checkedAt: string,
) {
  const reset = DateTime.make(Number(response.billingCycleEnd));
  const resetsAt =
    Number(response.billingCycleEnd) > 0 && Option.isSome(reset)
      ? DateTime.formatIso(reset.value)
      : undefined;
  const cycleStart = Number(response.billingCycleStart);
  const windowDurationMins =
    resetsAt && cycleStart > 0
      ? Math.round((Number(response.billingCycleEnd) - cycleStart) / 60_000)
      : 0;
  const windows: ServerProviderUsageWindow[] = [];
  if (response.planUsage) {
    for (const { id, label } of CURSOR_USAGE_WINDOWS) {
      const usedPercent = response.planUsage[id];
      if (usedPercent === undefined || !Number.isFinite(usedPercent)) continue;
      windows.push({
        id,
        kind: "monthly",
        label,
        usedPercent: clampPercent(usedPercent),
        ...(resetsAt ? { resetsAt } : {}),
        ...(windowDurationMins > 0 ? { windowDurationMins } : {}),
      });
    }
  }
  return windows.length > 0
    ? makeUsageLimits({ checkedAt, windows })
    : makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
}

export const readCursorUsageLimits = Effect.fn("readCursorUsageLimits")(function* (
  settings: Pick<CursorSettings, "apiEndpoint">,
  environment: NodeJS.ProcessEnv = process.env,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  return yield* Effect.gen(function* () {
    const endpoint = (
      settings.apiEndpoint?.trim() ||
      environment.CURSOR_API_ENDPOINT?.trim() ||
      DEFAULT_CURSOR_API_ENDPOINT
    ).replace(/\/$/, "");
    let token = environment.CURSOR_AUTH_TOKEN?.trim();
    const apiKey = environment.CURSOR_API_KEY?.trim();
    let keyHash: string | undefined;
    let usedCachedToken = false;
    const exchangeAndCache = (rawKey: string, hash: string) =>
      exchangeCursorApiKey(rawKey).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, NO_REDIRECT),
        Effect.tap((accessToken) =>
          Effect.map(Clock.currentTimeMillis, (nowMs) =>
            setCachedExchangeToken(hash, accessToken, nowMs),
          ),
        ),
      );
    if (!token && apiKey) {
      if (endpoint !== DEFAULT_CURSOR_API_ENDPOINT) {
        return makeUnavailableUsageLimits({
          checkedAt,
          reason: "unsupported",
          message: "Grok Build usage for an API key requires the default Cursor endpoint.",
        });
      }
      keyHash = yield* sha256Hex(apiKey);
      const cached = getCachedExchangeToken(keyHash, yield* Clock.currentTimeMillis);
      if (cached !== undefined) {
        token = cached;
        usedCachedToken = true;
      } else {
        token = yield* exchangeAndCache(apiKey, keyHash);
      }
    }
    if (!token) return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
    const client = yield* HttpClient.HttpClient;
    const fetchUsage = (accessToken: string) =>
      client
        .execute(
          HttpClientRequest.post(
            `${endpoint}/aiserver.v1.DashboardService/GetCurrentPeriodUsage`,
          ).pipe(
            HttpClientRequest.bearerToken(accessToken),
            HttpClientRequest.setHeaders({
              "connect-protocol-version": "1",
              "x-cursor-client-type": "cli",
            }),
            HttpClientRequest.bodyJsonUnsafe({}),
          ),
        )
        .pipe(Effect.provideService(FetchHttpClient.RequestInit, NO_REDIRECT));

    let response = yield* fetchUsage(token);
    if (
      (response.status === 401 || response.status === 403) &&
      keyHash !== undefined &&
      apiKey !== undefined
    ) {
      exchangeTokenCache.delete(keyHash);
      if (usedCachedToken) {
        const refreshedToken = yield* exchangeAndCache(apiKey, keyHash);
        response = yield* fetchUsage(refreshedToken);
        if (response.status === 401 || response.status === 403) {
          exchangeTokenCache.delete(keyHash);
        }
      }
    }
    const body = yield* HttpClientResponse.schemaBodyJson(CursorUsageResponse)(
      yield* HttpClientResponse.filterStatusOk(response),
    );
    return cursorUsageResponseToLimits(body, checkedAt);
  }).pipe(
    Effect.timeout("10 seconds"),
    Effect.orElseSucceed(() =>
      makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: "Grok Build could not read usage limits.",
      }),
    ),
  );
});
