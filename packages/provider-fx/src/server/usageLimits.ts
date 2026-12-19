import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@t3tools/contracts";
import {
  type CommandResult,
  nonEmptyTrimmed,
  providerProbeEnvironment,
} from "@t3tools/provider-core/server/snapshotProbe";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { FxSettings } from "../settings.ts";
import { FX_DEFAULT_MODEL_SLUG, FX_GATEWAY_BACKEND_ID } from "./constants.ts";
import { decodeFxStatus, fxAuth, isUnknownFxBackend, runFxProbe } from "./status.ts";

const FX_TOKEN_PASS_SESSION_WINDOW_ID = "token_pass_session";
const FX_TOKEN_PASS_MONTHLY_WINDOW_ID = "token_pass_monthly";
const FX_TOKEN_PASS_WINDOW_DURATION_MINS = 5 * 60;
const DECIMAL_PATTERN = /^\d+(?:\.\d+)?$/;
const SIGNED_DECIMAL_PATTERN = /^-?\d+(?:\.\d+)?$/;
const UNSUPPORTED_USAGE_COMMAND_PATTERN =
  /unknown (?:command|subcommand|option|flag)|unexpected argument|unrecognized/i;

const FAILED_MESSAGE = "Could not read fx Token Pass limits.";
const REFRESH_NEEDED_MESSAGE =
  "fx sign-in needs a refresh. Send a message in fx, then refresh limits.";

const FxTokenPassWindow = Schema.Struct({
  limit: Schema.optional(Schema.NullOr(Schema.String)),
  used: Schema.optional(Schema.NullOr(Schema.String)),
  used_percent: Schema.optional(Schema.NullOr(Schema.Number)),
  started_at: Schema.optional(Schema.NullOr(Schema.String)),
  resets_at: Schema.optional(Schema.NullOr(Schema.String)),
});

const FxTokenPass = Schema.Struct({
  granted: Schema.optional(Schema.NullOr(Schema.String)),
  remaining: Schema.optional(Schema.NullOr(Schema.String)),
  resets_at: Schema.optional(Schema.NullOr(Schema.String)),
  window: Schema.optional(Schema.NullOr(FxTokenPassWindow)),
});

const FxUsageOutput = Schema.fromJsonString(
  Schema.Struct({
    kind: Schema.Literal("usage"),
    source: Schema.optional(Schema.String),
    status: Schema.optional(Schema.String),
    reason: Schema.optional(Schema.NullOr(Schema.String)),
    token_pass: Schema.optional(Schema.NullOr(FxTokenPass)),
  }),
);
const decodeFxUsageOutput = Schema.decodeUnknownOption(FxUsageOutput);

function parseNonNegativeDecimal(value: string | null | undefined): number | undefined {
  const trimmed = nonEmptyTrimmed(value ?? undefined);
  if (trimmed === undefined || !DECIMAL_PATTERN.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function parseDecimal(value: string | null | undefined): number | undefined {
  const trimmed = nonEmptyTrimmed(value ?? undefined);
  if (trimmed === undefined || !SIGNED_DECIMAL_PATTERN.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseIsoTimestamp(value: string | null | undefined): string | undefined {
  const trimmed = nonEmptyTrimmed(value ?? undefined);
  if (trimmed === undefined) return undefined;
  const parsed = DateTime.make(trimmed);
  return Option.isSome(parsed) ? DateTime.formatIso(parsed.value) : undefined;
}

/**
 * Maps `fx usage --period today --json` to Token Pass windows.
 * fx fetches `/coding-agent/v1/credits` before usage reports, so `token_pass` can be populated
 * even when a Hobby team's usage report fails with `status: "failed"`.
 */
export function fxUsageOutputToLimits(
  result: CommandResult,
  checkedAt: string,
  options?: { readonly credentialFingerprint?: string | undefined },
): ServerProviderUsageLimits {
  const decoded = decodeFxUsageOutput(result.stdout.trim());
  if (Option.isNone(decoded)) {
    if (
      result.code !== 0 &&
      (isUnknownFxBackend(result) ||
        UNSUPPORTED_USAGE_COMMAND_PATTERN.test(`${result.stdout}\n${result.stderr}`))
    ) {
      return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
    }
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: FAILED_MESSAGE,
    });
  }

  const { status, reason, token_pass: tokenPass } = decoded.value;
  if (tokenPass === undefined) {
    return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
  }
  if (tokenPass === null) {
    if (status === "unavailable" && reason === "refresh_needed") {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: REFRESH_NEEDED_MESSAGE,
      });
    }
    if (status === "failed" && reason !== "not_available") {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: FAILED_MESSAGE,
      });
    }
    return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
  }

  const granted = parseNonNegativeDecimal(tokenPass.granted);
  const remaining = parseDecimal(tokenPass.remaining);
  const monthlyResetsAt = parseIsoTimestamp(tokenPass.resets_at);
  const monthlyWindow: ServerProviderUsageWindow | undefined =
    granted !== undefined && granted > 0 && remaining !== undefined
      ? {
          id: FX_TOKEN_PASS_MONTHLY_WINDOW_ID,
          kind: "monthly",
          label: "Token Pass monthly",
          usedPercent: clampPercent(((granted - remaining) / granted) * 100),
          ...(monthlyResetsAt ? { resetsAt: monthlyResetsAt } : {}),
        }
      : undefined;

  const windows: ServerProviderUsageWindow[] = [];
  // Matches fx's `showsWindow`: hide the 5-hour cap once the month's credit is spent.
  const monthlyUsedUp = monthlyWindow !== undefined && remaining !== undefined && remaining <= 0;
  if (tokenPass.window !== undefined && tokenPass.window !== null && !monthlyUsedUp) {
    const limit = parseNonNegativeDecimal(tokenPass.window.limit);
    const used = parseNonNegativeDecimal(tokenPass.window.used);
    const usedPercent =
      limit !== undefined && limit > 0 && used !== undefined
        ? clampPercent((used / limit) * 100)
        : typeof tokenPass.window.used_percent === "number" &&
            Number.isFinite(tokenPass.window.used_percent)
          ? clampPercent(tokenPass.window.used_percent)
          : undefined;
    if (usedPercent !== undefined) {
      const startedAt = parseIsoTimestamp(tokenPass.window.started_at);
      const resetsAt = parseIsoTimestamp(tokenPass.window.resets_at);
      const startedAtMs = startedAt ? Date.parse(startedAt) : Number.NaN;
      const resetsAtMs = resetsAt ? Date.parse(resetsAt) : Number.NaN;
      const windowDurationMins =
        Number.isFinite(startedAtMs) && Number.isFinite(resetsAtMs) && resetsAtMs > startedAtMs
          ? Math.round((resetsAtMs - startedAtMs) / 60_000)
          : FX_TOKEN_PASS_WINDOW_DURATION_MINS;
      windows.push({
        id: FX_TOKEN_PASS_SESSION_WINDOW_ID,
        kind: "session",
        label: "Token Pass session",
        usedPercent,
        ...(resetsAt ? { resetsAt } : {}),
        ...(windowDurationMins > 0 ? { windowDurationMins } : {}),
      });
    }
  }
  if (monthlyWindow !== undefined) {
    windows.push(monthlyWindow);
  }
  if (windows.length === 0) {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: "fx did not return usable Token Pass limits.",
    });
  }
  return {
    ...makeUsageLimits({ checkedAt, windows }),
    ...(options?.credentialFingerprint
      ? { credentialFingerprint: options.credentialFingerprint }
      : {}),
  };
}

export interface FxUsageLimitsProbeResult {
  readonly usageLimits: ServerProviderUsageLimits;
  readonly auth?: { readonly workspaceId?: string | null | undefined };
}

export const readFxUsageLimits = Effect.fn("readFxUsageLimits")(function* (
  settings: FxSettings,
  environment: NodeJS.ProcessEnv,
  gatewayStatus?: {
    readonly signedIn: boolean | undefined;
    readonly team: string | undefined;
  },
): Effect.fn.Return<FxUsageLimitsProbeResult, never, ChildProcessSpawner.ChildProcessSpawner> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  if (!settings.enabled) {
    return { usageLimits: makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" }) };
  }
  const probeEnv = {
    ...providerProbeEnvironment(environment),
    FX_PROVIDER: FX_GATEWAY_BACKEND_ID,
    FX_MODEL: FX_DEFAULT_MODEL_SLUG,
  };
  let signedIn = gatewayStatus?.signedIn;
  let team = gatewayStatus?.team;
  let statusConfirmed = gatewayStatus?.signedIn !== undefined;
  if (gatewayStatus === undefined) {
    const statusOutput = yield* runFxProbe(settings, ["status", "--json"], probeEnv);
    if (Option.isSome(statusOutput) && isUnknownFxBackend(statusOutput.value)) {
      return {
        usageLimits: makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" }),
        auth: { workspaceId: null },
      };
    }
    const status = Option.getOrUndefined(
      Option.flatMap(
        Option.filter(statusOutput, (output) => output.code === 0),
        (output) => decodeFxStatus(output.stdout),
      ),
    );
    statusConfirmed = status !== undefined;
    const authStatus = fxAuth(status?.auth).status;
    signedIn = authStatus === "unknown" ? undefined : authStatus === "authenticated";
    team = signedIn === false ? undefined : nonEmptyTrimmed(status?.team ?? undefined);
  }
  const auth =
    team !== undefined
      ? { workspaceId: team }
      : signedIn === false || statusConfirmed
        ? { workspaceId: null }
        : undefined;
  if (signedIn === false) {
    return {
      usageLimits: makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" }),
      ...(auth ? { auth } : {}),
    };
  }
  const output = yield* runFxProbe(settings, ["usage", "--period", "today", "--json"], probeEnv);
  if (Option.isNone(output)) {
    return {
      usageLimits: makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: FAILED_MESSAGE,
      }),
      ...(auth ? { auth } : {}),
    };
  }
  const usageDecoded =
    auth === undefined ? decodeFxUsageOutput(output.value.stdout.trim()) : Option.none();
  const signedOutInUsage =
    Option.isSome(usageDecoded) &&
    usageDecoded.value.status === "unavailable" &&
    usageDecoded.value.reason === "no_gateway_sign_in";
  const resolvedAuth = signedOutInUsage ? { workspaceId: null } : auth;
  return {
    usageLimits: fxUsageOutputToLimits(output.value, checkedAt, {
      credentialFingerprint: team === undefined ? undefined : `team:${team}`,
    }),
    ...(resolvedAuth ? { auth: resolvedAuth } : {}),
  };
});
