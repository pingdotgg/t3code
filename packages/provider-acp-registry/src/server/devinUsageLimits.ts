import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";

const USAGE_PROBE_TIMEOUT = "10 seconds";
const DEFAULT_WEBAPP_HOST = "app.devin.ai";
const SIGN_IN_MESSAGE = "Sign in to Devin to see usage limits.";

export interface DevinCredentials {
  readonly windsurfApiKey?: string | undefined;
  readonly apiServerUrl?: string | undefined;
  readonly devinWebappHost?: string | undefined;
  readonly devinApiUrl?: string | undefined;
}

/** The credentials file is flat `key = "value"` TOML written by the Devin CLI sign-in. */
export function parseDevinCredentials(content: string): DevinCredentials {
  const entries = new Map<string, string>();
  for (const line of content.split("\n")) {
    const match = line.match(/^\s*([A-Za-z0-9_.]+)\s*=\s*"((?:[^"\\]|\\.)*)"\s*$/);
    if (match === null) continue;
    entries.set(match[1]!, match[2]!.replaceAll('\\"', '"').replaceAll("\\\\", "\\"));
  }
  return {
    windsurfApiKey: entries.get("windsurf_api_key"),
    apiServerUrl: entries.get("api_server_url"),
    devinWebappHost: entries.get("devin_webapp_host"),
    devinApiUrl: entries.get("devin_api_url"),
  };
}

// Protobuf-JSON encodes int64 fields as strings, so numeric fields accept both.
const Int64ish = Schema.Union([Schema.Number, Schema.String]);
const DevinUserStatusResponse = Schema.Struct({
  userStatus: Schema.optional(
    Schema.Struct({
      userId: Schema.optional(Schema.String),
      email: Schema.optional(Schema.String),
      planStatus: Schema.optional(
        Schema.Struct({
          planInfo: Schema.optional(
            Schema.Struct({
              planName: Schema.optional(Schema.String),
              hideDailyQuota: Schema.optional(Schema.Boolean),
              monthlyPromptCredits: Schema.optional(Int64ish),
              devinInfo: Schema.optional(
                Schema.Struct({
                  webappHost: Schema.optional(Schema.String),
                }),
              ),
            }),
          ),
          planEnd: Schema.optional(Schema.String),
          availablePromptCredits: Schema.optional(Int64ish),
          dailyQuotaRemainingPercent: Schema.optional(Int64ish),
          weeklyQuotaRemainingPercent: Schema.optional(Int64ish),
          dailyQuotaResetAtUnix: Schema.optional(Int64ish),
          weeklyQuotaResetAtUnix: Schema.optional(Int64ish),
        }),
      ),
    }),
  ),
});
export type DevinUserStatusResponse = typeof DevinUserStatusResponse.Type;

function finiteNumber(value: number | string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function resetsAtFromUnixSeconds(value: number | string | undefined): string | undefined {
  const seconds = finiteNumber(value);
  if (seconds === undefined || seconds <= 0) return undefined;
  const instant = DateTime.make(seconds * 1000);
  return Option.isSome(instant) ? DateTime.formatIso(instant.value) : undefined;
}

export function devinUserStatusToLimits(
  response: DevinUserStatusResponse,
  checkedAt: string,
): ServerProviderUsageLimits {
  const planStatus = response.userStatus?.planStatus;
  const planInfo = planStatus?.planInfo;
  const windows: ServerProviderUsageWindow[] = [];

  const weeklyRemaining = finiteNumber(planStatus?.weeklyQuotaRemainingPercent);
  if (weeklyRemaining !== undefined) {
    const resetsAt = resetsAtFromUnixSeconds(planStatus?.weeklyQuotaResetAtUnix);
    windows.push({
      id: "weekly",
      kind: "weekly",
      label: "Weekly",
      usedPercent: clampPercent(100 - weeklyRemaining),
      ...(resetsAt === undefined ? {} : { resetsAt }),
      windowDurationMins: 10_080,
    });
  }

  const dailyRemaining = finiteNumber(planStatus?.dailyQuotaRemainingPercent);
  if (dailyRemaining !== undefined && planInfo?.hideDailyQuota !== true) {
    const resetsAt = resetsAtFromUnixSeconds(planStatus?.dailyQuotaResetAtUnix);
    windows.push({
      id: "daily",
      kind: "session",
      label: "Daily",
      usedPercent: clampPercent(100 - dailyRemaining),
      ...(resetsAt === undefined ? {} : { resetsAt }),
      windowDurationMins: 1_440,
    });
  }

  const monthlyCredits = finiteNumber(planInfo?.monthlyPromptCredits);
  const availableCredits = finiteNumber(planStatus?.availablePromptCredits);
  if (
    monthlyCredits !== undefined &&
    monthlyCredits > 0 &&
    availableCredits !== undefined &&
    availableCredits >= 0
  ) {
    const planEnd = planStatus?.planEnd?.trim();
    windows.push({
      id: "credits",
      kind: "monthly",
      label: "Credits",
      usedPercent: clampPercent(((monthlyCredits - availableCredits) / monthlyCredits) * 100),
      ...(planEnd ? { resetsAt: planEnd } : {}),
    });
  }

  if (windows.length === 0) {
    return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
  }
  // Registry and local Devin instances share one login, so one fingerprint
  // collapses them into a single account in `collectLimitAccounts`.
  const accountIdentity =
    response.userStatus?.userId?.trim() || response.userStatus?.email?.trim().toLowerCase();
  const webappHost = planInfo?.devinInfo?.webappHost?.trim() || DEFAULT_WEBAPP_HOST;
  return {
    ...makeUsageLimits({ checkedAt, windows }),
    ...(accountIdentity ? { credentialFingerprint: `devin:${accountIdentity}` } : {}),
    externalUsage: {
      label: "Manage usage",
      url: `https://${webappHost}/settings/usage`,
    },
  };
}

/**
 * Reads Devin's seat-management usage with the key the Devin CLI stores in
 * `credentials.toml`. Without that sign-in there is nothing to read, so the
 * bars stay unsupported rather than failed.
 */
export const readDevinUsageLimits = Effect.fn("readDevinUsageLimits")(function* (
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<
  ServerProviderUsageLimits,
  never,
  FileSystem.FileSystem | Path.Path | HttpClient.HttpClient
> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  return yield* Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* HostProcess.HomeDirectory;
    const dataHome = environment.XDG_DATA_HOME?.trim() || path.join(home, ".local", "share");
    const content = yield* fileSystem
      .readFileString(path.join(dataHome, "devin", "credentials.toml"))
      .pipe(Effect.orElseSucceed(() => ""));
    const credentials = parseDevinCredentials(content);
    const apiKey = credentials.windsurfApiKey?.trim();
    const apiServerUrl = (
      environment.WINDSURF_API_SERVER_URL?.trim() ||
      credentials.apiServerUrl?.trim() ||
      ""
    ).replace(/\/+$/, "");
    if (!apiKey || !apiServerUrl) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: SIGN_IN_MESSAGE,
      });
    }
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.execute(
      HttpClientRequest.post(
        `${apiServerUrl}/exa.seat_management_pb.SeatManagementService/GetUserStatus`,
      ).pipe(
        HttpClientRequest.setHeaders({
          "content-type": "application/json",
          "connect-protocol-version": "1",
        }),
        HttpClientRequest.bodyJsonUnsafe({
          metadata: {
            apiKey,
            ideName: "devin-cli",
            // The server parses these as semver and answers 500 to any other shape.
            ideVersion: "0.0.0",
            extensionName: "devin-cli",
            extensionVersion: "0.0.0",
          },
        }),
      ),
    );
    const body = yield* HttpClientResponse.schemaBodyJson(DevinUserStatusResponse)(
      yield* HttpClientResponse.filterStatusOk(response),
    );
    return devinUserStatusToLimits(body, checkedAt);
  }).pipe(
    Effect.timeout(USAGE_PROBE_TIMEOUT),
    Effect.orElseSucceed(() =>
      makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: "Devin could not read usage limits.",
      }),
    ),
  );
});
