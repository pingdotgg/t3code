import type { ServerProviderUsageWindow } from "@t3tools/contracts";
import type { CursorSettings } from "../settings.ts";
import { CURSOR_USAGE_WINDOWS } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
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

const CursorPlanInfoResponse = Schema.Struct({
  planInfo: Schema.optional(
    Schema.Struct({
      planName: Schema.optional(Schema.String),
      includedUsagePeriod: Schema.optional(Schema.Unknown),
      includedUsageResetsAt: Schema.optional(Schema.Unknown),
    }),
  ),
});

type CursorPlanInfo = NonNullable<typeof CursorPlanInfoResponse.Type.planInfo>;
const MINUTE_MS = 60_000;
const WEEK_MS = 7 * 24 * 60 * MINUTE_MS;

function declaredIncludedKind(value: unknown): "weekly" | "monthly" | undefined {
  if (value === 2 || value === "WEEKLY" || value === "INCLUDED_USAGE_PERIOD_WEEKLY")
    return "weekly";
  if (value === 1 || value === "MONTHLY" || value === "INCLUDED_USAGE_PERIOD_MONTHLY")
    return "monthly";
  return undefined;
}

function plausibleWeeklyReset(value: unknown, checkedAt: string) {
  const timestamp = typeof value === "number" || typeof value === "string" ? Number(value) : NaN;
  const now = Date.parse(checkedAt);
  if (
    !Number.isFinite(now) ||
    !Number.isSafeInteger(timestamp) ||
    timestamp <= now ||
    timestamp - now > WEEK_MS
  ) {
    return undefined;
  }
  const reset = DateTime.make(timestamp);
  return Option.isSome(reset) ? DateTime.formatIso(reset.value) : undefined;
}

/** Cursor's dashboard percentages include bonus usage; spend / limit does not. */
export function cursorUsageResponseToLimits(
  response: typeof CursorUsageResponse.Type,
  checkedAt: string,
  plan?: CursorPlanInfo,
) {
  const cycleEnd = Number(response.billingCycleEnd);
  const reset = DateTime.make(cycleEnd);
  const resetsAt =
    cycleEnd > 0 && Option.isSome(reset) ? DateTime.formatIso(reset.value) : undefined;
  const cycleStart = Number(response.billingCycleStart);
  const cycleDurationMillis = resetsAt && cycleStart > 0 ? cycleEnd - cycleStart : 0;
  const windowDurationMins = Math.round(cycleDurationMillis / MINUTE_MS);
  const periodKind = cycleDurationMillis === WEEK_MS ? "weekly" : "monthly";
  // The plan declares the included allowance cadence separately from subscription billing.
  const declaredKind = declaredIncludedKind(plan?.includedUsagePeriod);
  const includedKind = declaredKind ?? periodKind;
  const includedReset =
    declaredKind === "weekly"
      ? plausibleWeeklyReset(plan?.includedUsageResetsAt, checkedAt)
      : undefined;
  const windows: ServerProviderUsageWindow[] = [];
  if (response.planUsage) {
    for (const { id, label } of CURSOR_USAGE_WINDOWS) {
      const usedPercent = response.planUsage[id];
      if (usedPercent === undefined || !Number.isFinite(usedPercent)) continue;
      const included = id !== "apiPercentUsed";
      const kind = included ? includedKind : periodKind;
      const resetAt =
        included && declaredKind === "weekly"
          ? (includedReset ?? (periodKind === "weekly" ? resetsAt : undefined))
          : resetsAt;
      const duration =
        included && declaredKind === "weekly" && resetAt
          ? WEEK_MS / MINUTE_MS
          : kind === "weekly" && periodKind !== "weekly"
            ? 0
            : windowDurationMins;
      windows.push({
        id,
        kind,
        label,
        usedPercent: clampPercent(usedPercent),
        ...(resetAt ? { resetsAt: resetAt } : {}),
        ...(duration > 0 ? { windowDurationMins: duration } : {}),
      });
    }
  }
  const named = plan?.planName?.trim();
  return windows.length > 0
    ? makeUsageLimits({ checkedAt, windows, ...(named ? { plan: named } : {}) })
    : makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
}

function dashboardRequest(endpoint: string, token: string, method: string) {
  return HttpClientRequest.post(`${endpoint}/aiserver.v1.DashboardService/${method}`).pipe(
    HttpClientRequest.bearerToken(token),
    HttpClientRequest.setHeaders({
      "connect-protocol-version": "1",
      "x-cursor-client-type": "cli",
    }),
    HttpClientRequest.bodyJsonUnsafe({}),
  );
}

// Shorter than the usage timeout, so a slow plan lookup never costs the usage reading.
const readCursorPlanInfo = Effect.fn("readCursorPlanInfo")(
  function* (client: HttpClient.HttpClient, endpoint: string, token: string) {
    const response = yield* client.execute(dashboardRequest(endpoint, token, "GetPlanInfo"));
    const body = yield* HttpClientResponse.schemaBodyJson(CursorPlanInfoResponse)(
      yield* HttpClientResponse.filterStatusOk(response),
    );
    return body.planInfo;
  },
  Effect.timeout("5 seconds"),
  Effect.orElseSucceed(() => undefined),
);

export const readCursorUsageLimits = Effect.fn("readCursorUsageLimits")(function* (
  settings: Pick<CursorSettings, "apiEndpoint">,
  environment: NodeJS.ProcessEnv = process.env,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const completedUsage = yield* Ref.make<
    ReturnType<typeof cursorUsageResponseToLimits> | undefined
  >(undefined);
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
          message: "Cursor usage for an API key requires the default Cursor endpoint.",
        });
      }
      token = yield* exchangeCursorApiKey(apiKey);
    }
    if (!token) return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
    const client = yield* HttpClient.HttpClient;
    const [body, plan] = yield* Effect.all(
      [
        client.execute(dashboardRequest(endpoint, token, "GetCurrentPeriodUsage")).pipe(
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.flatMap(HttpClientResponse.schemaBodyJson(CursorUsageResponse)),
          Effect.tap((body) =>
            Ref.set(completedUsage, cursorUsageResponseToLimits(body, checkedAt)),
          ),
        ),
        readCursorPlanInfo(client, endpoint, token),
      ],
      { concurrency: "unbounded" },
    );
    return cursorUsageResponseToLimits(body, checkedAt, plan);
  }).pipe(
    Effect.timeout("10 seconds"),
    Effect.catch(() =>
      Ref.get(completedUsage).pipe(
        Effect.map(
          (usage) =>
            usage ??
            makeUnavailableUsageLimits({
              checkedAt,
              reason: "probeFailed",
              message: "Cursor could not read usage limits.",
            }),
        ),
      ),
    ),
  );
});
