import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import type { RunId } from "@t3tools/contracts/baseSchemas";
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

export function allBlockedNotice(
  earliestResetMs: number,
  timeZone?: string,
  subject: "bot" | "thread" = "bot",
): string {
  const who = subject === "bot" ? "this bot" : "this thread";
  return Number.isFinite(earliestResetMs)
    ? `Every provider ${who} can use has hit a limit. The earliest resets at ${formatResetTime(earliestResetMs, timeZone)}; send a message then to continue.`
    : `Every provider ${who} can use has hit a limit. Send a message once one is available to continue.`;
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

/** A person's thread's failover turn sends this message id, naming the run it continues. */
const THREAD_FAILOVER_MESSAGE_PREFIX = "thread-failover:";

const sameModel = (left: ModelSelection, right: ModelSelection) =>
  left.instanceId === right.instanceId && left.model === right.model;

/**
 * While a thread still sits on the model an automatic failover chose, the model it had before
 * the first failover. A manual pick or a switch back ends that state, so this returns undefined.
 */
function threadFailoverOrigin(input: {
  readonly runs: ReadonlyArray<
    Pick<OrchestrationV2Run, "id" | "ordinal" | "userMessageId" | "modelSelection">
  >;
  readonly threadSelection: ModelSelection;
}):
  | { readonly primary: ModelSelection; readonly current: ModelSelection; readonly runId: RunId }
  | undefined {
  const isFailover = (run: { readonly userMessageId: string }) =>
    run.userMessageId.startsWith(THREAD_FAILOVER_MESSAGE_PREFIX);
  const latest = input.runs
    .filter(isFailover)
    .reduce<(typeof input.runs)[number] | undefined>(
      (best, run) => (best === undefined || run.ordinal > best.ordinal ? run : best),
      undefined,
    );
  if (latest === undefined || !sameModel(latest.modelSelection, input.threadSelection)) {
    return undefined;
  }
  const byId = new Map(input.runs.map((run) => [run.id as string, run]));
  let origin = latest;
  for (let hops = 0; hops < input.runs.length && isFailover(origin); hops++) {
    const source = byId.get(origin.userMessageId.slice(THREAD_FAILOVER_MESSAGE_PREFIX.length));
    if (source === undefined) return undefined;
    origin = source;
  }
  if (isFailover(origin)) return undefined;
  return { primary: origin.modelSelection, current: latest.modelSelection, runId: latest.id };
}

const REASONING_OPTION_IDS = new Set([
  "effort",
  "reasoningEffort",
  "reasoning_effort",
  "thinkingLevel",
  "thought_level",
]);
const isReasoningOption = (id: string, descriptor?: ProviderOptionDescriptor) =>
  REASONING_OPTION_IDS.has(id) ||
  (descriptor?.type === "select" && descriptor.role === "reasoning");

/**
 * The fallback selection with the interrupted turn's reasoning effort, when the fallback model
 * offers that level and its entry does not already set one.
 */
export function carryReasoningEffort(input: {
  readonly from: ModelSelection;
  readonly to: ModelSelection;
  readonly descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined;
}): ModelSelection {
  const effort = input.from.options?.find((option) => isReasoningOption(option.id))?.value;
  if (typeof effort !== "string") return input.to;
  if (input.to.options?.some((option) => isReasoningOption(option.id))) return input.to;
  const descriptor = input.descriptors?.find(
    (candidate) => candidate.type === "select" && isReasoningOption(candidate.id, candidate),
  );
  if (descriptor?.type !== "select" || !descriptor.options.some((choice) => choice.id === effort)) {
    return input.to;
  }
  return {
    ...input.to,
    options: [...(input.to.options ?? []), { id: descriptor.id, value: effort }],
  };
}

export interface ThreadFailoverRecords {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly turnItems: Parameters<typeof latestRootProviderFailure>[1];
}

const latestRun = <Run extends { readonly ordinal: number }>(runs: ReadonlyArray<Run>) =>
  runs.reduce<Run | undefined>(
    (best, run) => (best === undefined || run.ordinal > best.ordinal ? run : best),
    undefined,
  );

export type ThreadFailoverPlan =
  | { readonly type: "none" }
  | { readonly type: "all_blocked"; readonly notice: string }
  | {
      readonly type: "switch";
      readonly to: ModelSelection;
      readonly messageId: string;
      readonly text: string;
      readonly notice: string;
      /** When the thread's own provider resets, to switch back if it is idle then. */
      readonly switchBackAtMs: number | undefined;
    };

/** What a thread does after `runId` failed: move to its next provider, say all are limited, or nothing. */
export function planThreadFailover(input: {
  readonly records: ThreadFailoverRecords & {
    readonly messages: ReadonlyArray<{ readonly id: string; readonly text: string }>;
  };
  readonly runId: string;
  readonly threadSelection: ModelSelection;
  readonly instances: ReadonlyArray<FailoverInstance>;
  readonly fallbacks: ReadonlyArray<ModelSelection> | undefined;
  readonly nameOf: (instanceId: string) => string;
  readonly descriptorsOf: (
    instanceId: ProviderInstanceId,
    model: string,
  ) => ReadonlyArray<ProviderOptionDescriptor> | undefined;
  readonly nowMs: number;
}): ThreadFailoverPlan {
  const { runs, turnItems, messages } = input.records;
  const run = runs.find((candidate) => candidate.id === input.runId);
  // Only the thread's latest turn; a later one already moved on.
  if (run?.status !== "failed" || latestRun(runs)?.id !== run.id) return { type: "none" };
  const limit = providerLimitFromFailure(latestRootProviderFailure(run, turnItems));
  if (limit === null) return { type: "none" };
  const primary =
    threadFailoverOrigin({ runs, threadSelection: input.threadSelection })?.primary ??
    run.modelSelection;
  const chain = botFailoverChain({
    primary,
    fallbacks: input.fallbacks,
    instances: input.instances,
    requiresBotToolPolicy: false,
  });
  const blocks = providerBlocksFromRuns({ runs, turnItems });
  const decision = chooseFailover({
    chain,
    currentInstanceId: run.providerInstanceId,
    blocks,
    nowMs: input.nowMs,
  });
  if (decision.type === "none") return decision;
  if (decision.type === "all_blocked") {
    return {
      type: "all_blocked",
      notice: allBlockedNotice(decision.earliestResetMs, undefined, "thread"),
    };
  }
  const to = carryReasoningEffort({
    from: run.modelSelection,
    to: decision.to,
    descriptors: input.descriptorsOf(decision.to.instanceId, decision.to.model),
  });
  const fromName = input.nameOf(run.providerInstanceId);
  const toName = input.nameOf(to.instanceId);
  const originalText = messages.find((message) => message.id === run.userMessageId)?.text ?? "";
  const primaryUntilMs = blockedAt(blocks, primary.instanceId, input.nowMs)?.untilMs;
  return {
    type: "switch",
    to,
    messageId: `${THREAD_FAILOVER_MESSAGE_PREFIX}${run.id}`,
    text: failoverContinuationText({ fromName, toName, limit, originalText }),
    notice: failoverNotice({ fromName, toName, limit }),
    switchBackAtMs: primaryUntilMs,
  };
}

export type ThreadSwitchBackPlan =
  | { readonly type: "none" }
  | { readonly type: "wait"; readonly untilMs: number }
  | {
      readonly type: "switch";
      readonly to: ModelSelection;
      readonly afterRunId: string;
      readonly notice: string;
    };

/**
 * At a turn boundary, whether a thread an automatic failover moved goes back to its own model.
 * Waits while that provider is still limited; a manual pick or a running turn leaves it alone.
 */
export function planThreadSwitchBack(input: {
  readonly records: ThreadFailoverRecords;
  readonly threadSelection: ModelSelection;
  readonly nameOf: (instanceId: string) => string;
  readonly nowMs: number;
}): ThreadSwitchBackPlan {
  const { runs } = input.records;
  if (runs.some((run) => run.completedAt === null)) return { type: "none" };
  const origin = threadFailoverOrigin({ runs, threadSelection: input.threadSelection });
  if (origin === undefined || origin.primary.instanceId === origin.current.instanceId) {
    return { type: "none" };
  }
  const block = blockedAt(
    providerBlocksFromRuns(input.records),
    origin.primary.instanceId,
    input.nowMs,
  );
  if (block !== undefined) return { type: "wait", untilMs: block.untilMs };
  return {
    type: "switch",
    to: origin.primary,
    afterRunId: latestRun(runs)!.id,
    notice: switchBackNotice({
      fromName: input.nameOf(origin.current.instanceId),
      toName: input.nameOf(origin.primary.instanceId),
    }),
  };
}
