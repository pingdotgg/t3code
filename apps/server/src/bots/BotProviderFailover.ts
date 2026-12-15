import type {
  ModelSelection,
  OrchestrationV2ProviderFailure,
  OrchestrationV2Run,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";

export type ProviderLimitReason = "usage_limit" | "rate_limit" | "overloaded" | "quota" | "auth";

export interface ProviderLimit {
  readonly reason: ProviderLimitReason;
  /** When the provider said the limit lifts; null when it did not say. */
  readonly resetAt: string | null;
}

// Structured codes adapters attach to failures. A failed turn already ran out the provider's own
// retries, so an overload or rate limit here is one that persisted.
const RATE_LIMIT_CODES = new Set(["api_error_429", "rate_limit_exceeded", "rate_limited"]);
const OVERLOAD_CODES = new Set(["api_error_529", "api_error_503", "overloaded"]);
const QUOTA_CODES = new Set([
  "api_error_402",
  "insufficient_quota",
  "credits_exhausted",
  "billing_error",
  "subscription_sharing_usage_limit_exceeded",
  "usage_limit_exceeded",
]);
const AUTH_CODES = new Set(["api_error_401", "authentication_failed", "auth_expired"]);

/** A failure that a different provider could get past, read from structured fields only. */
export function providerLimitFromFailure(
  failure: OrchestrationV2ProviderFailure | null,
): ProviderLimit | null {
  if (failure === null) return null;
  const code = failure.code ?? "";
  const resetAt = failure.resetAt ?? null;
  if (failure.class === "usage_limit") {
    return {
      reason: QUOTA_CODES.has(code)
        ? "quota"
        : RATE_LIMIT_CODES.has(code)
          ? "rate_limit"
          : "usage_limit",
      resetAt,
    };
  }
  if (QUOTA_CODES.has(code)) return { reason: "quota", resetAt };
  if (RATE_LIMIT_CODES.has(code)) return { reason: "rate_limit", resetAt };
  if (OVERLOAD_CODES.has(code)) return { reason: "overloaded", resetAt };
  if (AUTH_CODES.has(code)) return { reason: "auth", resetAt: null };
  return null;
}

// Without a reset time, try the provider again after this long. Auth needs a person, so longer.
const COOLDOWN_MS: Record<ProviderLimitReason, number> = {
  usage_limit: 60 * 60 * 1000,
  rate_limit: 15 * 60 * 1000,
  overloaded: 15 * 60 * 1000,
  quota: 6 * 60 * 60 * 1000,
  auth: 6 * 60 * 60 * 1000,
};

export interface ProviderBlock extends ProviderLimit {
  /** When the block lifts: the reset time, or the cooldown after the failure. */
  readonly untilMs: number;
}

export type ProviderBlocks = ReadonlyMap<ProviderInstanceId, ProviderBlock>;

/**
 * Each provider instance's latest limit on this thread. A later completed turn on the same
 * instance clears it.
 */
export function providerBlocksFromRuns(input: {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly turnItems: Parameters<typeof latestRootProviderFailure>[1];
}): ProviderBlocks {
  const blocks = new Map<ProviderInstanceId, ProviderBlock>();
  const finished = input.runs
    .filter(
      (run) => run.completedAt !== null && (run.status === "failed" || run.status === "completed"),
    )
    .toSorted(
      (left, right) =>
        DateTime.toEpochMillis(left.completedAt!) - DateTime.toEpochMillis(right.completedAt!),
    );
  for (const run of finished) {
    if (run.status === "completed") {
      blocks.delete(run.providerInstanceId);
      continue;
    }
    const limit = providerLimitFromFailure(latestRootProviderFailure(run, input.turnItems));
    if (limit === null) continue;
    const resetMs = limit.resetAt === null ? Number.NaN : Date.parse(limit.resetAt);
    blocks.set(run.providerInstanceId, {
      ...limit,
      untilMs: Number.isFinite(resetMs)
        ? resetMs
        : DateTime.toEpochMillis(run.completedAt!) + COOLDOWN_MS[limit.reason],
    });
  }
  return blocks;
}

export interface FailoverInstance {
  readonly instanceId: ProviderInstanceId;
  readonly enabled: boolean;
  /** Signed in and installed, so it can take a turn now. */
  readonly ready: boolean;
  /** Can enforce a bot's tool policy, which a team bot requires. */
  readonly supportsBotToolPolicy: boolean;
  readonly defaultModel: string | undefined;
}

/**
 * The bot's primary first, then its fallbacks: the bot's own list when it has one, otherwise
 * every other usable instance in settings order. One entry per instance.
 */
export function botFailoverChain(input: {
  readonly primary: ModelSelection;
  readonly fallbacks: ReadonlyArray<ModelSelection> | undefined;
  readonly instances: ReadonlyArray<FailoverInstance>;
  readonly requiresBotToolPolicy: boolean;
}): ReadonlyArray<ModelSelection> {
  const byId = new Map(input.instances.map((instance) => [instance.instanceId, instance]));
  const usable = (instanceId: ProviderInstanceId) => {
    const instance = byId.get(instanceId);
    return (
      instance !== undefined &&
      instance.enabled &&
      instance.ready &&
      (!input.requiresBotToolPolicy || instance.supportsBotToolPolicy)
    );
  };
  const candidates =
    input.fallbacks ??
    input.instances.flatMap((instance) =>
      instance.defaultModel === undefined
        ? []
        : [{ instanceId: instance.instanceId, model: instance.defaultModel }],
    );
  const chain: Array<ModelSelection> = [input.primary];
  const seen = new Set<string>([input.primary.instanceId]);
  for (const selection of candidates) {
    if (seen.has(selection.instanceId) || !usable(selection.instanceId)) continue;
    seen.add(selection.instanceId);
    chain.push(selection);
  }
  return chain;
}

const blockedAt = (blocks: ProviderBlocks, instanceId: ProviderInstanceId, nowMs: number) => {
  const block = blocks.get(instanceId);
  return block !== undefined && block.untilMs > nowMs ? block : undefined;
};

export type FailoverDecision =
  | { readonly type: "switch"; readonly to: ModelSelection }
  | { readonly type: "all_blocked"; readonly earliestResetMs: number }
  | { readonly type: "none" };

/**
 * Where a bot goes after its current provider hit a limit: the first unblocked entry of its
 * chain other than the current one. Never the current instance, so a limit cannot loop.
 */
export function chooseFailover(input: {
  readonly chain: ReadonlyArray<ModelSelection>;
  readonly currentInstanceId: ProviderInstanceId;
  readonly blocks: ProviderBlocks;
  readonly nowMs: number;
}): FailoverDecision {
  if (blockedAt(input.blocks, input.currentInstanceId, input.nowMs) === undefined) {
    return { type: "none" };
  }
  const to = input.chain.find(
    (selection) =>
      selection.instanceId !== input.currentInstanceId &&
      blockedAt(input.blocks, selection.instanceId, input.nowMs) === undefined,
  );
  if (to !== undefined) return { type: "switch", to };
  const earliestResetMs = Math.min(
    ...input.chain.map(
      (selection) =>
        blockedAt(input.blocks, selection.instanceId, input.nowMs)?.untilMs ?? Infinity,
    ),
  );
  return { type: "all_blocked", earliestResetMs };
}

/**
 * At a turn boundary, the highest-priority entry ahead of the current one whose limit has
 * lifted, or undefined to stay put.
 */
export function chooseSwitchBack(input: {
  readonly chain: ReadonlyArray<ModelSelection>;
  readonly currentInstanceId: ProviderInstanceId;
  readonly blocks: ProviderBlocks;
  readonly nowMs: number;
}): ModelSelection | undefined {
  for (const selection of input.chain) {
    if (selection.instanceId === input.currentInstanceId) return undefined;
    if (blockedAt(input.blocks, selection.instanceId, input.nowMs) === undefined) return selection;
  }
  return undefined;
}

const REASON_TEXT: Record<ProviderLimitReason, string> = {
  usage_limit: "usage limit",
  rate_limit: "rate limit",
  overloaded: "provider overloaded",
  quota: "credits or quota used up",
  auth: "sign-in expired",
};

export function formatResetTime(ms: number, timeZone?: string): string {
  return DateTime.format(DateTime.makeUnsafe(ms), {
    locale: "en-US",
    hour: "numeric",
    minute: "2-digit",
    timeZone: timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
  });
}

function describeLimit(limit: ProviderLimit, timeZone?: string): string {
  const resetMs = limit.resetAt === null ? Number.NaN : Date.parse(limit.resetAt);
  return Number.isFinite(resetMs)
    ? `${REASON_TEXT[limit.reason]} until ${formatResetTime(resetMs, timeZone)}`
    : REASON_TEXT[limit.reason];
}

export function failoverNotice(input: {
  readonly fromName: string;
  readonly toName: string;
  readonly limit: ProviderLimit;
  readonly timeZone?: string;
}): string {
  return `Switched from ${input.fromName} to ${input.toName}: ${describeLimit(input.limit, input.timeZone)}.`;
}

export function switchBackNotice(input: { readonly fromName: string; readonly toName: string }) {
  return `Switched back from ${input.fromName} to ${input.toName}: its limit has reset.`;
}

export function allBlockedNotice(earliestResetMs: number, timeZone?: string): string {
  return Number.isFinite(earliestResetMs)
    ? `Every provider this bot can use has hit a limit. The earliest resets at ${formatResetTime(earliestResetMs, timeZone)}; send a message then to continue.`
    : "Every provider this bot can use has hit a limit. Send a message once one is available to continue.";
}

/** The text a failover turn sends: the interrupted request again, with why it moved. */
export function failoverContinuationText(input: {
  readonly fromName: string;
  readonly toName: string;
  readonly limit: ProviderLimit;
  readonly originalText: string;
}): string {
  const header = `${input.fromName} stopped this turn (${REASON_TEXT[input.limit.reason]}), so it continues on ${input.toName}. Pick up where the previous provider left off.`;
  return input.originalText.trim() === ""
    ? header
    : `${header}\n\nThe request that turn was working on:\n\n${input.originalText}`;
}
