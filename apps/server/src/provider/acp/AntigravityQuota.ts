import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as EffectAcpErrors from "effect-acp/errors";

import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";

import { isAntigravitySignInRequiredError } from "../antigravityAuthSupport.ts";

export const ANTIGRAVITY_QUOTA_METHOD = "_antigravity/quota";

const QUOTA_REQUEST_TIMEOUT = "30 seconds";
const READ_FAILED_MESSAGE = "Could not read Antigravity limits. Refresh limits to retry.";
const HOUR_WINDOW = /^([1-9]\d?)h$/u;
const KNOWN_WINDOW_SUFFIX = "-(?:\\d+h|daily|weekly|monthly|quota)$";
const DEFAULT_GEMINI_BUCKET = new RegExp(`^gemini${KNOWN_WINDOW_SUFFIX}`, "u");
const SHARED_THIRD_PARTY_BUCKET = new RegExp(`^3p${KNOWN_WINDOW_SUFFIX}`, "u");

const QuotaBucket = Schema.Struct({
  bucketId: Schema.optional(Schema.String),
  displayName: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  window: Schema.optional(Schema.String),
  remainingFraction: Schema.optional(Schema.Number),
  remainingAmount: Schema.optional(Schema.Number),
  disabled: Schema.optional(Schema.Boolean),
  resetTime: Schema.optional(Schema.String),
});

const QuotaGroup = Schema.Struct({
  displayName: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  buckets: Schema.optional(Schema.Array(QuotaBucket)),
});

const QuotaResponse = Schema.Struct({
  supported: Schema.Boolean,
  checkedAt: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  groups: Schema.Array(QuotaGroup),
});

const decodeQuotaResponse = Schema.decodeUnknownEffect(QuotaResponse);
const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);
const isAcpConnectionClosedError = (error: EffectAcpErrors.AcpError): boolean =>
  error._tag === "AcpProcessExitedError" || error._tag === "AcpTransportError";

export type AntigravityQuotaRuntime = Pick<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  "request"
>;

export type AntigravityQuotaReadResult =
  | { readonly _tag: "limits"; readonly limits: ServerProviderUsageLimits }
  | { readonly _tag: "unauthenticated" }
  | { readonly _tag: "unadvertised" }
  | { readonly _tag: "closed" };

function parsePositiveIso(value: string | undefined): {
  readonly iso: string;
  readonly epochMs: number;
} | null {
  if (!value?.trim()) return null;
  const parsed = DateTime.make(value);
  if (Option.isNone(parsed)) return null;
  const epochMs = DateTime.toEpochMillis(parsed.value);
  if (!Number.isFinite(epochMs) || epochMs <= 0) return null;
  return { iso: DateTime.formatIso(parsed.value), epochMs };
}

function classifyWindow(bucket: typeof QuotaBucket.Type): {
  readonly kind: ServerProviderUsageWindow["kind"];
  readonly windowDurationMins?: number;
  readonly suffix: string;
} {
  const raw = bucket.window?.trim().toLowerCase() ?? "";
  if (raw === "weekly") {
    return { kind: "weekly", windowDurationMins: 7 * 24 * 60, suffix: "Weekly" };
  }
  if (raw === "monthly") {
    return { kind: "monthly", windowDurationMins: 30 * 24 * 60, suffix: "Monthly" };
  }
  if (raw === "daily") {
    return { kind: "other", windowDurationMins: 24 * 60, suffix: "Daily" };
  }
  const hourMatch = HOUR_WINDOW.exec(raw);
  if (hourMatch !== null) {
    const hours = Number(hourMatch[1]);
    return { kind: "session", windowDurationMins: hours * 60, suffix: `${hours}-hour` };
  }
  return { kind: "other", suffix: bucket.displayName?.trim() || "Quota" };
}

function bucketResetIso(
  bucket: typeof QuotaBucket.Type,
  windowDurationMins: number | undefined,
  referenceMs: number,
): string | undefined {
  const parsed = parsePositiveIso(bucket.resetTime);
  if (parsed === null) return undefined;
  // Untouched rolling windows can report a full-window reset before any usage starts the clock.
  const untouched =
    bucket.remainingFraction !== undefined &&
    bucket.remainingFraction >= 1 &&
    !bucket.description?.trim() &&
    windowDurationMins !== undefined &&
    Number.isFinite(referenceMs) &&
    Math.abs(parsed.epochMs - referenceMs - windowDurationMins * 60_000) <= 60_000;
  return untouched ? undefined : parsed.iso;
}

function bucketFamilyLabel(
  bucketId: string,
  group: typeof QuotaGroup.Type,
  bucket: typeof QuotaBucket.Type,
): string {
  if (DEFAULT_GEMINI_BUCKET.test(bucketId)) return "Gemini";
  if (SHARED_THIRD_PARTY_BUCKET.test(bucketId)) return "Claude & GPT (shared)";
  return group.displayName?.trim() || bucket.displayName?.trim() || bucketId;
}

function remainingFractionToUsedPercent(remainingFraction: number): number {
  const clamped = Math.max(0, Math.min(1, remainingFraction));
  const raw = (1 - clamped) * 100;
  const rounded = Math.round(raw * 10_000) / 10_000;
  // Never round a still-positive remaining fraction up to 100% (exhausted).
  return clampPercent(clamped > 0 && rounded >= 100 ? raw : rounded);
}

export const parseAntigravityQuotaResponse = (
  response: unknown,
  fallbackCheckedAt: string,
): Effect.Effect<ServerProviderUsageLimits, Schema.SchemaError> =>
  decodeQuotaResponse(response).pipe(
    Effect.map((decoded) => {
      const reportedCheckedAt = parsePositiveIso(decoded.checkedAt);
      const checkedAt = reportedCheckedAt?.iso ?? fallbackCheckedAt;
      const referenceMs = reportedCheckedAt?.epochMs ?? Date.parse(checkedAt);
      if (!decoded.supported) {
        return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
      }
      const windows = new Map<string, ServerProviderUsageWindow>();
      for (const group of decoded.groups) {
        for (const bucket of group.buckets ?? []) {
          if (bucket.disabled) continue;
          const id = bucket.bucketId?.trim();
          const remaining = bucket.remainingFraction;
          if (!id || remaining === undefined || !Number.isFinite(remaining)) continue;
          const { kind, windowDurationMins, suffix } = classifyWindow(bucket);
          const family = bucketFamilyLabel(id, group, bucket);
          const label =
            family.toLowerCase() === suffix.toLowerCase() ? family : `${family} · ${suffix}`;
          const resetsAt = bucketResetIso(bucket, windowDurationMins, referenceMs);
          windows.set(id, {
            id,
            kind,
            label,
            usedPercent: remainingFractionToUsedPercent(remaining),
            ...(resetsAt === undefined ? {} : { resetsAt }),
            ...(windowDurationMins === undefined ? {} : { windowDurationMins }),
          });
        }
      }
      return makeUsageLimits({ checkedAt, windows: windows.values() });
    }),
  );

export const readAntigravityQuota = Effect.fn("readAntigravityQuota")(function* (
  runtime: AntigravityQuotaRuntime,
  options?: {
    readonly refresh?: boolean;
    /** Ignore transport exits when a live session shuts down during a background read. */
    readonly ignoreClosed?: boolean;
  },
): Effect.fn.Return<AntigravityQuotaReadResult> {
  const fail = (checkedAt: string): AntigravityQuotaReadResult => ({
    _tag: "limits",
    limits: makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: READ_FAILED_MESSAGE,
    }),
  });
  const payload = options?.refresh ? { refresh: true } : {};
  return yield* runtime.request(ANTIGRAVITY_QUOTA_METHOD, payload).pipe(
    Effect.timeoutOption(QUOTA_REQUEST_TIMEOUT),
    Effect.flatMap((result): Effect.Effect<AntigravityQuotaReadResult> =>
      Effect.gen(function* () {
        const checkedAt = DateTime.formatIso(yield* DateTime.now);
        if (Option.isNone(result)) return fail(checkedAt);
        return yield* parseAntigravityQuotaResponse(result.value, checkedAt).pipe(
          Effect.map((limits): AntigravityQuotaReadResult => ({ _tag: "limits", limits })),
          Effect.orElseSucceed(() => fail(checkedAt)),
        );
      }),
    ),
    Effect.catch((error): Effect.Effect<AntigravityQuotaReadResult> =>
      Effect.gen(function* () {
        if (isAntigravitySignInRequiredError(error)) {
          return { _tag: "unauthenticated" };
        }
        if (isAcpRequestError(error) && error.code === -32601) {
          return { _tag: "unadvertised" };
        }
        if (options?.ignoreClosed && isAcpConnectionClosedError(error)) {
          return { _tag: "closed" };
        }
        return fail(DateTime.formatIso(yield* DateTime.now));
      }),
    ),
  );
});
