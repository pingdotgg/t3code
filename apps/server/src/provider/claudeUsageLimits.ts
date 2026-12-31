import type { SDKControlGetUsageResponse, SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";
import type {
  ProviderUsageLimitsUpdate,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import { claudeScopedWindowId } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";

const SESSION_MINS = 5 * 60;
const WEEK_MINS = 7 * 24 * 60;

const WINDOWS: Readonly<
  Record<string, Pick<ServerProviderUsageWindow, "kind" | "label" | "windowDurationMins">>
> = {
  five_hour: { kind: "session", label: "Session", windowDurationMins: SESSION_MINS },
  seven_day: { kind: "weekly", label: "Weekly", windowDurationMins: WEEK_MINS },
};

/** Reuse probed display names for streamed bucket types so mid-turn updates target the same row. */
const OVERAGE_INCLUDED_EVENT_TYPE = "seven_day_overage_included";

// The SDK does not yet type the spend budget returned by `get_usage`.
const SpendMoney = Schema.Struct({
  amount_minor: Schema.Natural,
  currency: Schema.NonEmptyString,
  exponent: Schema.Natural,
});
const decodeSpendBudget = Schema.decodeUnknownOption(
  Schema.Struct({ enabled: Schema.Boolean, used: SpendMoney, limit: SpendMoney }),
);

// The SDK does not yet type the per-window `unifiedWindows` the CLI streams on every change.
const UnifiedWindow = Schema.Struct({
  utilization: Schema.Finite,
  resetsAt: Schema.optionalKey(Schema.Finite),
});
const decodeUnifiedWindows = Schema.decodeUnknownOption(
  Schema.Struct({
    five_hour: Schema.optionalKey(UnifiedWindow),
    seven_day: Schema.optionalKey(UnifiedWindow),
    [OVERAGE_INCLUDED_EVENT_TYPE]: Schema.optionalKey(UnifiedWindow),
  }),
);

export interface ClaudeScopedLimitNames {
  readonly overageIncluded: string | undefined;
  /** The account the names came from, so a failed probe on another account cannot inherit them. */
  readonly account?: {
    readonly email: string | undefined;
    readonly workspaceId: string | undefined;
    readonly accountCheckedAt?: string | undefined;
    readonly workspaceCheckedAt?: string | undefined;
  };
}

export const makeClaudeScopedLimitNames = Ref.make<ClaudeScopedLimitNames>({
  overageIncluded: undefined,
});

function scopedWindow(
  displayName: string,
  usedPercent: number,
  resetsAt: string | undefined,
  id = claudeScopedWindowId(displayName),
): ServerProviderUsageWindow {
  return {
    id,
    kind: "weekly",
    label: displayName,
    windowDurationMins: WEEK_MINS,
    usedPercent: clampPercent(usedPercent),
    ...(resetsAt ? { resetsAt } : {}),
  };
}

function percentFromAmounts(used: number | null | undefined, limit: number | null | undefined) {
  if (
    typeof used !== "number" ||
    typeof limit !== "number" ||
    !Number.isFinite(used) ||
    !Number.isFinite(limit) ||
    used < 0 ||
    limit <= 0
  ) {
    return undefined;
  }
  const percent = (used / limit) * 100;
  return Number.isFinite(percent) ? clampPercent(percent) : undefined;
}

function readSpendPercent(rateLimits: NonNullable<SDKControlGetUsageResponse["rate_limits"]>) {
  const spend = Option.getOrUndefined(
    decodeSpendBudget((rateLimits as { readonly spend?: unknown }).spend),
  );
  // Minor-unit ratios require matching currency and scale; spend.percent is rounded.
  if (
    spend?.enabled &&
    spend.used.currency.trim().length > 0 &&
    spend.used.currency.trim() === spend.limit.currency.trim() &&
    spend.used.exponent === spend.limit.exponent
  ) {
    const percent = percentFromAmounts(spend.used.amount_minor, spend.limit.amount_minor);
    if (percent !== undefined) return percent;
  }

  const extra = rateLimits.extra_usage;
  if (extra?.is_enabled !== true) return undefined;
  const percent = percentFromAmounts(extra.used_credits, extra.monthly_limit) ?? extra.utilization;
  return typeof percent === "number" && Number.isFinite(percent) && percent >= 0
    ? clampPercent(percent)
    : undefined;
}

/**
 * `model_scoped` shipped in the CLI after the SDK typings we pin, so it is
 * read structurally until the `.d.ts` catches up.
 */
interface ModelScopedWindow {
  readonly display_name: string;
  readonly utilization: number | null;
  readonly resets_at: string | null;
}

function readModelScoped(rateLimits: object): ReadonlyArray<ModelScopedWindow> {
  const raw = (rateLimits as { readonly model_scoped?: unknown }).model_scoped;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (entry): entry is ModelScopedWindow =>
      typeof entry === "object" &&
      entry !== null &&
      typeof (entry as ModelScopedWindow).display_name === "string",
  );
}

function isoFromEpochSeconds(value: number | undefined): string | undefined {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return undefined;
  const dt = DateTime.make(value * 1000);
  return Option.isSome(dt) ? DateTime.formatIso(dt.value) : undefined;
}

function isoFromString(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const dt = DateTime.make(value);
  return Option.isSome(dt) ? DateTime.formatIso(dt.value) : undefined;
}

function makeWindow(
  id: keyof typeof WINDOWS & string,
  usedPercent: number,
  resetsAt: string | undefined,
): ServerProviderUsageWindow {
  const window = WINDOWS[id]!;
  return {
    id,
    ...window,
    usedPercent: clampPercent(usedPercent),
    ...(resetsAt ? { resetsAt } : {}),
  };
}

function streamedWindow(
  type: string,
  utilization: number,
  resetsAtSeconds: number | undefined,
  names: ClaudeScopedLimitNames,
): ServerProviderUsageWindow | undefined {
  const usedPercent = utilization * 100;
  const resetsAt = isoFromEpochSeconds(resetsAtSeconds);
  if (type in WINDOWS) {
    const window = makeWindow(type, usedPercent, resetsAt);
    if (resetsAt) return window;
    // Omit duration without a reset so borrowed weekly timestamps do not gain session pace.
    const { windowDurationMins: _, ...withoutDuration } = window;
    return withoutDuration;
  }
  if (type !== OVERAGE_INCLUDED_EVENT_TYPE) return undefined;
  // Accounts whose probe never succeeds never learn the model name; the row keeps its ID either way.
  return scopedWindow(
    names.overageIncluded ?? "Model-scoped",
    usedPercent,
    resetsAt,
    OVERAGE_INCLUDED_EVENT_TYPE,
  );
}

/** Stream utilization is 0-1. */
export function claudeRateLimitEventToUpdate(
  info: SDKRateLimitInfo,
  names: ClaudeScopedLimitNames,
): ProviderUsageLimitsUpdate | undefined {
  const unified = Option.getOrUndefined(
    decodeUnifiedWindows((info as { readonly unifiedWindows?: unknown }).unifiedWindows),
  );
  const windows: ServerProviderUsageWindow[] = [];
  for (const [type, entry] of Object.entries(unified ?? {})) {
    const window = streamedWindow(
      type,
      entry.utilization,
      entry.resetsAt ?? (type === info.rateLimitType ? info.resetsAt : undefined),
      names,
    );
    if (window) windows.push(window);
  }
  // Older CLIs stream only the top-level bucket, and only past a warning threshold.
  const type: string | undefined = info.rateLimitType;
  if (type && typeof info.utilization === "number") {
    const window = streamedWindow(type, info.utilization, info.resetsAt, names);
    if (window && !windows.some((existing) => existing.id === window.id)) windows.push(window);
  }
  return windows.length > 0 ? { windows } : undefined;
}

// `claude setup-token` credentials lack the profile scope, so `get_usage` reports neither limits nor a plan.
const SETUP_TOKEN_SOURCES = new Set([
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
]);

/** get_usage percentages are already 0-100. */
export function claudeUsageResponseToLimits(input: {
  readonly response: Pick<SDKControlGetUsageResponse, "rate_limits_available" | "rate_limits"> &
    Partial<Pick<SDKControlGetUsageResponse, "subscription_type">>;
  readonly checkedAt: string;
  readonly tokenSource?: string | undefined;
}): { readonly limits: ServerProviderUsageLimits; readonly names: ClaudeScopedLimitNames } {
  const { response, checkedAt } = input;
  if (!response.rate_limits_available || !response.rate_limits) {
    return {
      limits: makeUnavailableUsageLimits({
        checkedAt,
        // A plan account can stream limits that its token cannot read.
        reason:
          response.rate_limits_available ||
          response.subscription_type ||
          SETUP_TOKEN_SOURCES.has(input.tokenSource ?? "")
            ? "probeFailed"
            : "unsupported",
      }),
      names: { overageIncluded: undefined },
    };
  }
  const windows: ServerProviderUsageWindow[] = [];
  for (const id of Object.keys(WINDOWS)) {
    const window = response.rate_limits[id as "five_hour" | "seven_day"];
    if (!window || typeof window.utilization !== "number") continue;
    windows.push(makeWindow(id, window.utilization, isoFromString(window.resets_at)));
  }
  // An unstarted session has no clock; while the weekly limit is spent, it opens at the weekly reset.
  const session = windows.find((window) => window.id === "five_hour");
  const weekly = windows.find((window) => window.id === "seven_day");
  if (
    session &&
    session.usedPercent === 0 &&
    !session.resetsAt &&
    weekly?.resetsAt &&
    weekly.usedPercent >= 100
  ) {
    const { windowDurationMins: _, ...unstartedSession } = session;
    windows[windows.indexOf(session)] = { ...unstartedSession, resetsAt: weekly.resetsAt };
  }
  // The CLI's overage allowlist currently has one model; events refer to its first entry.
  let overageIncluded: string | undefined;
  for (const entry of readModelScoped(response.rate_limits)) {
    if (typeof entry.utilization !== "number") continue;
    windows.push(
      scopedWindow(
        entry.display_name,
        entry.utilization,
        isoFromString(entry.resets_at),
        // Streamed and probed readings of this bucket share one row; the name is only its label.
        overageIncluded === undefined ? OVERAGE_INCLUDED_EVENT_TYPE : undefined,
      ),
    );
    overageIncluded ??= entry.display_name;
  }
  const spendPercent = readSpendPercent(response.rate_limits);
  const extra = response.rate_limits.extra_usage;
  if (spendPercent !== undefined) {
    windows.push({
      id: "monthly_spend",
      kind: "monthly",
      label: "Monthly spend",
      usedPercent: spendPercent,
    });
  }
  return {
    limits: {
      ...makeUsageLimits({ checkedAt, windows }),
      ...(extra?.is_enabled && extra.monthly_limit === 0 ? { zeroSpendCap: true } : {}),
    },
    names: { overageIncluded },
  };
}

type ClaudeAccountIdentity = {
  readonly email?: string | undefined;
  readonly workspaceId?: string | undefined;
  /** When the probe read the account, so a probe that finishes late cannot take over a newer one's names. */
  readonly accountCheckedAt?: string | undefined;
  /** The workspace is read separately from the account, so it carries its own read time. */
  readonly workspaceCheckedAt?: string | undefined;
};

const readEarlier = (a: string | undefined, b: string | undefined) =>
  a !== undefined && b !== undefined && Date.parse(a) < Date.parse(b);
const readLater = (a: string | undefined, b: string | undefined) =>
  readEarlier(a, b) ? b : (a ?? b);

function ownsNames(names: ClaudeScopedLimitNames, identity: ClaudeAccountIdentity): boolean {
  const owner = names.account;
  // Not every path can read the workspace; an unknown one is not another account.
  return (
    owner !== undefined &&
    owner.email === identity.email?.toLowerCase() &&
    (owner.workspaceId === undefined ||
      identity.workspaceId === undefined ||
      owner.workspaceId === identity.workspaceId)
  );
}

/** Names learned on another account are dropped before this account's probe is recorded. */
export const claimClaudeScopedLimitNames = (
  namesRef: Ref.Ref<ClaudeScopedLimitNames>,
  identity: ClaudeAccountIdentity,
): Effect.Effect<void> =>
  Ref.update(namesRef, (names) => {
    const email = identity.email?.toLowerCase();
    const owner = names.account;
    if (ownsNames(names, identity)) {
      const workspaceRead = identity.workspaceId !== undefined;
      return {
        ...names,
        account: {
          email,
          workspaceId: workspaceRead ? identity.workspaceId : owner?.workspaceId,
          accountCheckedAt: readLater(identity.accountCheckedAt, owner?.accountCheckedAt),
          workspaceCheckedAt: workspaceRead
            ? readLater(identity.workspaceCheckedAt, owner?.workspaceCheckedAt)
            : owner?.workspaceCheckedAt,
        },
      };
    }
    // A late probe must not take over names from a newer read of what differs: the account or the workspace.
    const stale =
      owner?.email === email
        ? readEarlier(identity.workspaceCheckedAt, owner?.workspaceCheckedAt)
        : readEarlier(identity.accountCheckedAt, owner?.accountCheckedAt);
    if (stale) return names;
    return {
      overageIncluded: undefined,
      account: {
        email,
        workspaceId: identity.workspaceId,
        accountCheckedAt: identity.accountCheckedAt,
        workspaceCheckedAt: identity.workspaceCheckedAt,
      },
    };
  });

export const recordClaudeUsageResponse = (
  namesRef: Ref.Ref<ClaudeScopedLimitNames>,
  input: Parameters<typeof claudeUsageResponseToLimits>[0],
  identity: ClaudeAccountIdentity,
): Effect.Effect<ServerProviderUsageLimits> => {
  const { limits, names } = claudeUsageResponseToLimits(input);
  // A failed probe keeps the last known names so streamed buckets keep their label.
  if (limits.unavailable) return Effect.succeed(limits);
  // An overlapping probe for another account may have claimed the names since this one did.
  return Ref.update(namesRef, (current) =>
    ownsNames(current, identity) ? { ...current, ...names } : current,
  ).pipe(Effect.as(limits));
};
