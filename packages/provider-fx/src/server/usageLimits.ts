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

/** fx's own answer that no AI Gateway credential is left, which can postdate `fx status`. */
function fxUsageReportsSignOut(result: CommandResult): boolean {
  const output = Option.getOrUndefined(decodeFxUsageOutput(result.stdout.trim()));
  return output?.status === "unavailable" && output.reason === "no_gateway_sign_in";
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

/**
 * The AI Gateway sign-in `fx status` reports, or undefined when it could not be read.
 * An API key has no team, though fx still reports its Token Pass.
 */
const readFxGatewaySignIn = Effect.fn("readFxGatewaySignIn")(function* (
  settings: FxSettings,
  environment: NodeJS.ProcessEnv,
) {
  const output = Option.getOrUndefined(
    yield* runFxProbe(settings, ["status", "--json"], environment),
  );
  if (output === undefined) return undefined;
  if (isUnknownFxBackend(output)) return { signedIn: false, team: null };
  const status =
    output.code === 0 ? Option.getOrUndefined(decodeFxStatus(output.stdout)) : undefined;
  const auth = fxAuth(status?.auth).status;
  if (auth === "unknown") return undefined;
  const signedIn = auth === "authenticated";
  return {
    signedIn,
    team: signedIn ? (nonEmptyTrimmed(status?.team ?? undefined) ?? null) : null,
  };
});

/** Reads the Token Pass and the Gateway team it belongs to; `fx usage` does not name the team. */
export const readFxUsageLimits = Effect.fn("readFxUsageLimits")(function* (
  settings: FxSettings,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<
  {
    readonly usageLimits: ServerProviderUsageLimits;
    /** Omitted when the sign-in is unknown; a null id confirms there is no team. */
    readonly auth?: { readonly workspaceId: string | null };
  },
  never,
  ChildProcessSpawner.ChildProcessSpawner
> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const unsupported = makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
  if (!settings.enabled) return { usageLimits: unsupported };
  const failed = makeUnavailableUsageLimits({
    checkedAt,
    reason: "probeFailed",
    message: FAILED_MESSAGE,
  });
  const probeEnv = {
    ...providerProbeEnvironment(environment),
    FX_PROVIDER: FX_GATEWAY_BACKEND_ID,
    FX_MODEL: FX_DEFAULT_MODEL_SLUG,
  };

  const signIn = yield* readFxGatewaySignIn(settings, probeEnv);
  if (signIn?.signedIn === false) {
    return { usageLimits: unsupported, auth: { workspaceId: null } };
  }
  const identity = signIn === undefined ? {} : { auth: { workspaceId: signIn.team } };
  const output = Option.getOrUndefined(
    yield* runFxProbe(settings, ["usage", "--period", "today", "--json"], probeEnv),
  );
  if (output === undefined) return { usageLimits: failed, ...identity };
  if (fxUsageReportsSignOut(output)) {
    return { usageLimits: unsupported, auth: { workspaceId: null } };
  }
  const usageLimits = fxUsageOutputToLimits(output, checkedAt, {
    credentialFingerprint: signIn?.team ? `team:${signIn.team}` : undefined,
  });
  if (usageLimits.unavailable || signIn === undefined) return { usageLimits, ...identity };

  // The team can change while `fx usage` runs; never show one team's credit as another's.
  const signInAfter = yield* readFxGatewaySignIn(settings, probeEnv);
  if (signInAfter === undefined || (signInAfter.signedIn && signInAfter.team === signIn.team)) {
    return { usageLimits, ...identity };
  }
  return {
    usageLimits: signInAfter.signedIn ? failed : unsupported,
    auth: { workspaceId: signInAfter.team },
  };
});
