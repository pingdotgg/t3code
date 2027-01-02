import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type { CursorSettings } from "../settings.ts";
import {
  CURSOR_CREDIT_GRANT_WINDOW_PREFIX,
  CURSOR_USAGE_WINDOWS,
} from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import { DEFAULT_CURSOR_API_ENDPOINT, exchangeCursorApiKey } from "./apiKey.ts";

const PROBE_TIMEOUT_MS = 10_000;
const CREDIT_GRANTS_TIMEOUT_MS = 5_000;
const CREDIT_GRANTS_HEADROOM_MS = 500;

const Int64Like = Schema.Union([Schema.String, Schema.Number]);

const CursorUsageResponse = Schema.Struct({
  billingCycleStart: Schema.optional(Int64Like),
  billingCycleEnd: Schema.optional(Int64Like),
  planUsage: Schema.optional(
    Schema.Struct({
      totalPercentUsed: Schema.optional(Schema.Number),
      autoPercentUsed: Schema.optional(Schema.Number),
      apiPercentUsed: Schema.optional(Schema.Number),
    }),
  ),
});

const CursorCreditGrant = Schema.Struct({
  remainingCents: Schema.optional(Int64Like),
  totalCents: Schema.optional(Int64Like),
  expiresAtMs: Schema.optional(Int64Like),
  displayName: Schema.optional(Schema.String),
  percentUsed: Schema.optional(Schema.Number),
  applicableProducts: Schema.optional(Schema.Array(Schema.String)),
  appliesToAllProducts: Schema.optional(Schema.Boolean),
});

const CursorCreditGrantsResponse = Schema.Struct({
  grants: Schema.optional(Schema.Array(CursorCreditGrant)),
});

function creditGrantSlug(label: string): string {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "grant";
}

function creditGrantUsedPercent(grant: typeof CursorCreditGrant.Type): number | undefined {
  if (grant.percentUsed !== undefined && Number.isFinite(grant.percentUsed)) {
    return clampPercent(grant.percentUsed);
  }
  const totalCents = grant.totalCents !== undefined ? Number(grant.totalCents) : Number.NaN;
  const remainingCents = grant.remainingCents !== undefined ? Number(grant.remainingCents) : 0;
  if (!Number.isFinite(totalCents) || totalCents <= 0 || !Number.isFinite(remainingCents)) {
    return undefined;
  }
  return clampPercent(((totalCents - remainingCents) / totalCents) * 100);
}

function cursorCreditGrantWindows(
  response: typeof CursorCreditGrantsResponse.Type | undefined,
  checkedAt: string,
): ServerProviderUsageWindow[] {
  const grants = response?.grants;
  if (!grants || grants.length === 0) return [];
  const checkedAtMs = Date.parse(checkedAt);
  const seenIds = new Set<string>();
  const windows: ServerProviderUsageWindow[] = [];
  for (const grant of grants) {
    const expiresAtMs = grant.expiresAtMs !== undefined ? Number(grant.expiresAtMs) : Number.NaN;
    if (
      Number.isFinite(expiresAtMs) &&
      expiresAtMs > 0 &&
      Number.isFinite(checkedAtMs) &&
      expiresAtMs <= checkedAtMs
    ) {
      continue;
    }
    const usedPercent = creditGrantUsedPercent(grant);
    if (usedPercent === undefined) continue;
    const label = grant.displayName?.trim() || "Credit Grant";
    const baseId = `${CURSOR_CREDIT_GRANT_WINDOW_PREFIX}${creditGrantSlug(label)}`;
    let id = baseId;
    let count = 1;
    while (seenIds.has(id)) {
      count += 1;
      id = `${baseId}-${count}`;
    }
    seenIds.add(id);
    // Omit resetsAt: grant expiry removes remaining credits rather than refilling quota.
    windows.push({
      id,
      kind: "other",
      label,
      usedPercent,
    });
  }
  return windows;
}

/** Cursor's dashboard percentages include bonus usage; spend / limit does not. */
export function cursorUsageResponseToLimits(
  response: typeof CursorUsageResponse.Type,
  checkedAt: string,
  creditGrants?: typeof CursorCreditGrantsResponse.Type,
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
  windows.push(...cursorCreditGrantWindows(creditGrants, checkedAt));
  return windows.length > 0
    ? makeUsageLimits({ checkedAt, windows })
    : makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
}

export const readCursorUsageLimits = Effect.fn("readCursorUsageLimits")(function* (
  settings: Pick<CursorSettings, "apiEndpoint">,
  environment: NodeJS.ProcessEnv = process.env,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const startMs = yield* Clock.currentTimeMillis;
  return yield* Effect.gen(function* () {
    const endpoint = (
      settings.apiEndpoint?.trim() ||
      environment.CURSOR_API_ENDPOINT?.trim() ||
      DEFAULT_CURSOR_API_ENDPOINT
    ).replace(/\/$/, "");
    let token = environment.CURSOR_AUTH_TOKEN?.trim();
    const apiKey = environment.CURSOR_API_KEY?.trim();
    if (!token && apiKey) {
      if (endpoint !== DEFAULT_CURSOR_API_ENDPOINT) {
        return makeUnavailableUsageLimits({
          checkedAt,
          reason: "unsupported",
          message: "Grok Build usage for an API key requires the default Cursor endpoint.",
        });
      }
      token = yield* exchangeCursorApiKey(apiKey);
    }
    if (!token) return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
    const client = yield* HttpClient.HttpClient;
    const dashboardPost = (method: string) =>
      HttpClientRequest.post(`${endpoint}/aiserver.v1.DashboardService/${method}`).pipe(
        HttpClientRequest.bearerToken(token),
        HttpClientRequest.setHeaders({
          "connect-protocol-version": "1",
          "x-cursor-client-type": "cli",
        }),
        HttpClientRequest.bodyJsonUnsafe({}),
      );
    const readUsage = client
      .execute(dashboardPost("GetCurrentPeriodUsage"))
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(CursorUsageResponse)),
      );
    const elapsedMs = (yield* Clock.currentTimeMillis) - startMs;
    const remainingGrantMs = Math.min(
      CREDIT_GRANTS_TIMEOUT_MS,
      PROBE_TIMEOUT_MS - elapsedMs - CREDIT_GRANTS_HEADROOM_MS,
    );
    const readCreditGrants =
      remainingGrantMs <= 0
        ? Effect.undefined
        : client.execute(dashboardPost("GetClientVisibleCreditGrants")).pipe(
            Effect.flatMap(HttpClientResponse.filterStatusOk),
            Effect.flatMap(HttpClientResponse.schemaBodyJson(CursorCreditGrantsResponse)),
            Effect.timeoutOption(Duration.millis(remainingGrantMs)),
            Effect.map(Option.getOrUndefined),
            Effect.orElseSucceed(() => undefined),
          );
    const [usage, creditGrants] = yield* Effect.all([readUsage, readCreditGrants], {
      concurrency: "unbounded",
    });
    return cursorUsageResponseToLimits(usage, checkedAt, creditGrants);
  }).pipe(
    Effect.timeout(Duration.millis(PROBE_TIMEOUT_MS)),
    Effect.orElseSucceed(() =>
      makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: "Grok Build could not read usage limits.",
      }),
    ),
  );
});
