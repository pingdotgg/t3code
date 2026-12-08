import type { ServerProviderUsageWindow } from "@t3tools/contracts";
import type { CursorSettings } from "../settings.ts";
import { CURSOR_USAGE_WINDOWS, CURSOR_WEEKLY_INCLUDED_WINDOW } from "@t3tools/shared/usageLimits";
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

const UnifiedUsageStatus = Schema.Struct({
  isUnified: Schema.optionalKey(Schema.Boolean),
  hasNonZeroIncludedLimit: Schema.optionalKey(Schema.Boolean),
  includedLimitZero: Schema.optionalKey(Schema.Boolean),
  usagePercent: Schema.optionalKey(Schema.Finite),
  currentPeriodStart: Schema.optionalKey(Schema.String),
  nextResetTimestampUtc: Schema.optionalKey(Schema.String),
});

const LEGACY_USAGE_TIMEOUT = Duration.seconds(10);
const UNIFIED_PROBE_TIMEOUT = Duration.seconds(3);

function unifiedWeeklyWindow(
  status: typeof UnifiedUsageStatus.Type,
): ServerProviderUsageWindow | undefined {
  if (!status.isUnified || status.includedLimitZero) return undefined;

  const usedPercent = status.usagePercent ?? 0;
  const startMs = Date.parse(status.currentPeriodStart ?? "");
  const resetMs = Date.parse(status.nextResetTimestampUtc ?? "");
  // A fresh pool can report its period before reporting any usage or included-limit flag.
  const hasIncludedLimit = status.hasNonZeroIncludedLimit ?? (usedPercent > 0 || resetMs > startMs);
  if (!hasIncludedLimit) return undefined;

  const reset = DateTime.make(resetMs);
  const duration = Math.round((resetMs - startMs) / 60_000);
  return {
    id: CURSOR_WEEKLY_INCLUDED_WINDOW.id,
    label: CURSOR_WEEKLY_INCLUDED_WINDOW.label,
    kind: "weekly",
    usedPercent: clampPercent(usedPercent),
    ...(Option.isSome(reset) ? { resetsAt: DateTime.formatIso(reset.value) } : {}),
    ...(duration > 0 ? { windowDurationMins: duration } : {}),
  };
}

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
  const endpoint = (
    settings.apiEndpoint?.trim() ||
    environment.CURSOR_API_ENDPOINT?.trim() ||
    DEFAULT_CURSOR_API_ENDPOINT
  ).replace(/\/$/, "");
  const useUnifiedProbe = endpoint === DEFAULT_CURSOR_API_ENDPOINT;

  return yield* Effect.gen(function* () {
    let token = environment.CURSOR_AUTH_TOKEN?.trim();
    const apiKey = environment.CURSOR_API_KEY?.trim();
    if (!token && apiKey) {
      if (!useUnifiedProbe) {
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
    const bearer = token;
    const dashboardRequest = Effect.fn("CursorUsage.dashboardRequest")(function* (method: string) {
      const response = yield* client.execute(
        HttpClientRequest.post(`${endpoint}/aiserver.v1.DashboardService/${method}`).pipe(
          HttpClientRequest.bearerToken(bearer),
          HttpClientRequest.setHeaders({
            "connect-protocol-version": "1",
            "x-cursor-client-type": "cli",
          }),
          HttpClientRequest.bodyJsonUnsafe({}),
        ),
      );
      return yield* HttpClientResponse.filterStatusOk(response);
    });

    if (useUnifiedProbe) {
      // The legacy endpoint also returns percentages for unified accounts, with weekly bounds.
      const unified = yield* dashboardRequest("GetSandUsageStatus").pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(UnifiedUsageStatus)),
        Effect.timeout(UNIFIED_PROBE_TIMEOUT),
        Effect.option,
      );
      const weekly = Option.flatMap(unified, (status) =>
        Option.fromUndefinedOr(unifiedWeeklyWindow(status)),
      );
      if (Option.isSome(weekly)) {
        return makeUsageLimits({ checkedAt, windows: [weekly.value] });
      }
    }

    const body = yield* dashboardRequest("GetCurrentPeriodUsage").pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(CursorUsageResponse)),
      Effect.timeout(LEGACY_USAGE_TIMEOUT),
    );
    return cursorUsageResponseToLimits(body, checkedAt);
  }).pipe(
    Effect.timeout(
      useUnifiedProbe
        ? Duration.sum(LEGACY_USAGE_TIMEOUT, UNIFIED_PROBE_TIMEOUT)
        : LEGACY_USAGE_TIMEOUT,
    ),
    Effect.orElseSucceed(() =>
      makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: "Grok Build could not read usage limits.",
      }),
    ),
  );
});
