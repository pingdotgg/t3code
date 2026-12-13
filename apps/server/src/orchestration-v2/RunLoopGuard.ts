// @effect-diagnostics-next-line nodeBuiltinImport:off -- The synchronous guard hashes provider inputs before logging decisions.
import * as NodeCrypto from "node:crypto";
import type {
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  DEFAULT_RUN_LOOP_GUARD_SETTINGS,
  type RunLoopGuardSettings,
  type RunLoopRole,
  type RunLoopRoleLimit,
} from "@t3tools/contracts/runLoopGuard";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { stableStringify } from "@t3tools/shared/relaySigning";
import { commandIndicatesFailure, compactDynamicToolOutput } from "@t3tools/shared/toolOutput";
import * as Predicate from "effect/Predicate";

export type RunLoopAbortReasonCode =
  | "turn_cap_exceeded"
  | "tool_call_cap_exceeded"
  | "thrash_circuit_breaker";

export interface RunLoopAbortDecision {
  readonly code: RunLoopAbortReasonCode;
  readonly role: RunLoopRole;
  readonly reason: string;
  readonly observedCount: number;
  readonly limit: number;
  readonly errorSignature?: string;
}

interface RunLoopGuardSettledSample {
  readonly position: number;
  readonly inputKey: string | null;
  readonly failed: boolean;
}

export interface RunLoopGuardState {
  readonly role: RunLoopRole;
  readonly settings: RunLoopGuardSettings;
  readonly limits: RunLoopRoleLimit;
  readonly seenRootTurnIds: Set<ProviderTurnId>;
  readonly completedRootTurnIds: Set<ProviderTurnId>;
  readonly toolCallPositions: Map<TurnItemId, number | "settled">;
  windowStart: number;
  settledInWindow: number;
  readonly recentSettled: Array<RunLoopGuardSettledSample>;
  nextToolCheck: number;
  readonly failuresBySignature: Map<string, { count: number; stepIds: Set<string> }>;
  abortedDecision: RunLoopAbortDecision | null;
}

const COUNTED_TOOL_CALL_TYPES: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "command_execution",
  "dynamic_tool",
  "file_change",
  "file_search",
  "web_search",
  "subagent",
]);

const MAX_OUTPUT_SCAN_CHARS = 32_768;
const MAX_SIGNATURE_DETAIL_CHARS = 200;
const MAX_TRACKED_ERROR_SIGNATURES = 64;
const INTERACTIVE_CHECK_INTERVAL = 1_000;
const PROGRESS_SAMPLE_SIZE = 100;
const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*[A-Za-z]`, "g");
const ISO_TIMESTAMP_RE =
  /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/gi;
const ISO_DATE_RE = /\b\d{4}-\d{2}-\d{2}\b/g;
const TIME_OF_DAY_RE = /\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const UNIX_TMP_PATH_RE = /(?:\/private)?\/(?:tmp|var\/folders|dev\/shm)\/[^\s:'"`)\]]+/gi;
const WINDOWS_TMP_PATH_RE =
  /[A-Za-z]:\\(?:Users\\[^\\]+\\AppData\\Local\\Temp|Windows\\Temp)\\[^\s:'"`)\]]+/gi;
const GENERIC_TMP_TOKEN_RE = /\btmp[-_][a-z0-9_-]{3,}\b/gi;
const PID_RE = /\b(pid|process)\s*[:=#]?\s*\d+\b/gi;
const DURATION_RE = /\b\d+(?:\.\d+)?\s*(?:ms|ns|us|µs|s)\b/gi;
const HEX_ADDR_RE = /\b0x[0-9a-f]+\b/gi;
const LONG_HEX_HASH_RE = /\b[0-9a-f]{12,}\b/gi;

export function resolveRunLoopRole(input: {
  readonly appThread: Pick<OrchestrationV2AppThread, "lineage"> & {
    readonly createdBy?: OrchestrationV2AppThread["createdBy"];
    readonly delegatedFrom?: OrchestrationV2AppThread["delegatedFrom"];
  };
  readonly run: Pick<OrchestrationV2Run, "delegatedTaskId">;
  readonly message: Pick<
    ProviderAdapter.ProviderAdapterV2TurnMessage,
    "createdBy" | "scheduledTaskId"
  >;
}): RunLoopRole {
  if (input.message.scheduledTaskId !== undefined) {
    return "scheduled";
  }
  if (
    input.appThread.lineage.relationshipToParent === "subagent" ||
    input.appThread.delegatedFrom !== undefined ||
    input.run.delegatedTaskId !== undefined
  ) {
    return "delegated";
  }
  // User-created root threads remain interactive on background-task/delegate continuation wakes
  // (which ProviderContinuationService dispatches with createdBy: "agent").
  if (input.appThread.createdBy === "user") {
    return "interactive";
  }
  if (input.message.createdBy === "system" || input.appThread.createdBy === "system") {
    return "maintenance";
  }
  if (input.message.createdBy === "agent" || input.appThread.createdBy === "agent") {
    return "delegated";
  }
  return "interactive";
}

function resolveRunLoopLimits(
  settings: RunLoopGuardSettings | undefined,
  role: RunLoopRole,
): { readonly settings: RunLoopGuardSettings; readonly limits: RunLoopRoleLimit } {
  const effective = settings ?? DEFAULT_RUN_LOOP_GUARD_SETTINGS;
  return {
    settings: effective,
    limits: effective.limits[role],
  };
}

export function makeRunLoopGuardState(input: {
  readonly role: RunLoopRole;
  readonly settings?: RunLoopGuardSettings;
}): RunLoopGuardState {
  const resolved = resolveRunLoopLimits(input.settings, input.role);
  return {
    role: input.role,
    settings: resolved.settings,
    limits: resolved.limits,
    seenRootTurnIds: new Set(),
    completedRootTurnIds: new Set(),
    toolCallPositions: new Map(),
    windowStart: 0,
    settledInWindow: 0,
    recentSettled: [],
    nextToolCheck:
      input.role === "interactive"
        ? Math.min(INTERACTIVE_CHECK_INTERVAL, resolved.limits.maxToolCalls)
        : resolved.limits.maxToolCalls,
    failuresBySignature: new Map(),
    abortedDecision: null,
  };
}

function nonEmptyTrimmed(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function normalizeToolErrorDetail(raw: string): string {
  const normalized = raw
    .slice(0, 4_096)
    .replace(ANSI_ESCAPE_RE, "")
    .replace(ISO_TIMESTAMP_RE, "<ts>")
    .replace(ISO_DATE_RE, "<date>")
    .replace(TIME_OF_DAY_RE, "<time>")
    .replace(UUID_RE, "<uuid>")
    .replace(UNIX_TMP_PATH_RE, "<tmp>")
    .replace(WINDOWS_TMP_PATH_RE, "<tmp>")
    .replace(GENERIC_TMP_TOKEN_RE, "<tmp>")
    .replace(PID_RE, "$1 <pid>")
    .replace(DURATION_RE, "<dur>")
    .replace(HEX_ADDR_RE, "<hex>")
    .replace(LONG_HEX_HASH_RE, "<hash>")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  if (normalized.length <= MAX_SIGNATURE_DETAIL_CHARS) {
    return normalized;
  }
  return `${normalized.slice(0, MAX_SIGNATURE_DETAIL_CHARS - 3)}...`;
}

function digestToolInput(input: unknown): string | undefined {
  if (input == null) return undefined;
  try {
    return NodeCrypto.createHash("sha256").update(stableStringify(input)).digest("hex");
  } catch {
    return undefined;
  }
}

function formatErrorSignature(
  prefix: string,
  input: unknown,
  detail: string,
  title: string | null,
): string {
  const digest = digestToolInput(input);
  let identity = "input=unreported";
  if (digest !== undefined) {
    identity = `input=${digest}`;
  } else {
    const fallbackTitle = normalizeToolErrorDetail(title ?? "");
    if (fallbackTitle) {
      identity = `title=${NodeCrypto.createHash("sha256").update(fallbackTitle).digest("hex")}`;
    }
  }
  const signature = `${prefix} [${identity}]`;
  const normalizedDetail = normalizeToolErrorDetail(detail);
  return normalizedDetail.length === 0 ? signature : `${signature}: ${normalizedDetail}`;
}

function collectDynamicToolErrorText(
  value: unknown,
  state: { hasErrorTag: boolean; remainingNodes: number },
): string | undefined {
  if (state.remainingNodes-- <= 0 || value == null) return undefined;
  if (typeof value === "string") {
    const trimmed = nonEmptyTrimmed(value);
    if (trimmed === undefined) return undefined;
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return collectDynamicToolErrorText(JSON.parse(trimmed) as unknown, state) ?? trimmed;
      } catch {
        return trimmed;
      }
    }
    return trimmed;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      const text = collectDynamicToolErrorText(entry, state);
      if (text !== undefined) return text;
    }
    return undefined;
  }
  if (!Predicate.isObject(value)) return undefined;
  const tag = typeof value._tag === "string" ? value._tag : undefined;
  if (
    value.isError === true ||
    value.is_error === true ||
    value.error != null ||
    (tag !== undefined && /Error$|Failure$/.test(tag))
  ) {
    state.hasErrorTag = true;
  }
  for (const key of ["error", "message", "reason", "detail", "text"] as const) {
    const candidate = collectDynamicToolErrorText(value[key], state);
    if (candidate !== undefined) return candidate;
  }
  for (const key of ["structuredContent", "content"] as const) {
    if (value[key] !== undefined) {
      const candidate = collectDynamicToolErrorText(value[key], state);
      if (candidate !== undefined) return candidate;
    }
  }
  return tag;
}

function toolInput(item: OrchestrationV2TurnItem): unknown {
  switch (item.type) {
    case "command_execution":
      return item.input.trim() ? item.input : undefined;
    case "dynamic_tool":
      return item.input;
    case "file_change":
      return [
        item.fileName,
        item.changes?.map(({ operation, path, oldPath }) => [operation, path, oldPath]),
        item.diffStr,
        item.oldStr,
        item.newStr,
      ];
    case "file_search": {
      const pattern = nonEmptyTrimmed(item.pattern);
      return pattern === undefined ? undefined : [pattern, nonEmptyTrimmed(item.title)];
    }
    case "web_search": {
      const patterns = item.patterns?.map((pattern) => pattern.trim()).filter(Boolean);
      return patterns?.length ? patterns : undefined;
    }
    case "subagent":
      return nonEmptyTrimmed(item.prompt) === undefined
        ? undefined
        : [item.driver, item.providerInstanceId, item.prompt];
    default:
      return undefined;
  }
}

export function extractToolItemErrorSignature(item: OrchestrationV2TurnItem): string | undefined {
  switch (item.type) {
    case "command_execution": {
      const outputHead = item.output?.slice(0, MAX_OUTPUT_SCAN_CHARS);
      const failed = item.status === "failed" || commandIndicatesFailure(item);
      if (!failed) return undefined;
      const prefix =
        item.exitCode !== undefined && item.exitCode !== 0
          ? `command_execution(exit=${item.exitCode})`
          : "command_execution";
      const detail = nonEmptyTrimmed(outputHead) ?? nonEmptyTrimmed(item.title) ?? "command failed";
      return formatErrorSignature(prefix, toolInput(item), detail, item.title);
    }
    case "dynamic_tool": {
      const compact = item.output === undefined ? undefined : compactDynamicToolOutput(item.output);
      const scanState = { hasErrorTag: false, remainingNodes: 64 };
      const extractedText = collectDynamicToolErrorText(item.output, scanState);
      const failed = item.status === "failed" || compact?.isError === true || scanState.hasErrorTag;
      if (!failed) return undefined;
      const toolLabel = nonEmptyTrimmed(item.toolName) ?? "unknown";
      return formatErrorSignature(
        `dynamic_tool(${toolLabel})`,
        toolInput(item),
        extractedText ?? "tool failed",
        item.title,
      );
    }
    case "file_change": {
      if (item.status !== "failed") return undefined;
      return formatErrorSignature("file_change", toolInput(item), "file change failed", item.title);
    }
    case "file_search": {
      if (item.status !== "failed") return undefined;
      const preview = item.results
        ?.map((result) => nonEmptyTrimmed(result.preview))
        .find((value): value is string => value !== undefined);
      return formatErrorSignature(
        "file_search",
        toolInput(item),
        preview ?? "file search failed",
        item.title,
      );
    }
    case "web_search": {
      if (item.status !== "failed") return undefined;
      return formatErrorSignature("web_search", toolInput(item), "web search failed", item.title);
    }
    case "subagent": {
      if (item.status !== "failed") return undefined;
      return formatErrorSignature(
        "subagent",
        toolInput(item),
        nonEmptyTrimmed(item.result) ??
          nonEmptyTrimmed(item.progress) ??
          nonEmptyTrimmed(item.title) ??
          "subagent failed",
        item.title,
      );
    }
    default:
      return undefined;
  }
}

function recordAbort(
  state: RunLoopGuardState,
  decision: RunLoopAbortDecision,
): RunLoopAbortDecision {
  state.abortedDecision = decision;
  return decision;
}

function toolInputKey(item: OrchestrationV2TurnItem): string | null {
  const digest = digestToolInput(toolInput(item));
  if (digest === undefined) return null;
  const tool = item.type === "dynamic_tool" ? `dynamic_tool:${item.toolName}` : item.type;
  return `${tool}:${digest}`;
}

function recordSettledSample(
  state: RunLoopGuardState,
  position: number,
  inputKey: string | null,
  failed: boolean,
): void {
  // Sample by launch order within the active check window so late results from an earlier
  // window or early positions cannot spoof a newer polling loop, while in-flight parallel
  // calls at check time do not count against recently settled progress.
  if (state.nextToolCheck >= state.limits.maxToolCalls || position <= state.windowStart) {
    return;
  }
  state.settledInWindow += 1;
  const recent = state.recentSettled;
  const oldest = recent[0];
  if (
    recent.length >= PROGRESS_SAMPLE_SIZE &&
    oldest !== undefined &&
    position <= oldest.position
  ) {
    return;
  }
  const entry: RunLoopGuardSettledSample = { position, inputKey, failed };
  const newest = recent.at(-1);
  if (newest === undefined || position > newest.position) {
    recent.push(entry);
  } else {
    let insertAt = recent.length;
    while (insertAt > 0 && recent[insertAt - 1]!.position > position) {
      insertAt -= 1;
    }
    recent.splice(insertAt, 0, entry);
  }
  if (recent.length > PROGRESS_SAMPLE_SIZE) {
    recent.shift();
  }
}

function recordFailure(
  state: RunLoopGuardState,
  item: OrchestrationV2TurnItem,
  errorSignature: string,
): number | null {
  const failures = state.failuresBySignature;
  const entry = failures.get(errorSignature) ?? { count: 0, stepIds: new Set<string>() };
  // Parallel siblings are one attempt even when their replies arrive after a later step.
  if (item.providerStepId !== undefined) {
    if (entry.stepIds.has(item.providerStepId)) return null;
    entry.stepIds.add(item.providerStepId);
  }
  entry.count += 1;
  failures.delete(errorSignature);
  failures.set(errorSignature, entry);
  if (failures.size > MAX_TRACKED_ERROR_SIGNATURES) {
    const oldest = failures.keys().next();
    if (!oldest.done) failures.delete(oldest.value);
  }
  return entry.count;
}

export function seedRunLoopGuardState(
  state: RunLoopGuardState,
  input: {
    readonly attemptId: RunAttemptId;
    readonly rootThreadId: ThreadId;
    readonly rootRunId: RunId;
    readonly providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
    readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  },
): void {
  if (!state.settings.enabled) return;
  for (const turn of input.providerTurns) {
    if (turn.runAttemptId !== input.attemptId) continue;
    state.seenRootTurnIds.add(turn.id);
    if (turn.status === "completed") {
      state.completedRootTurnIds.add(turn.id);
    }
  }
  const countedItems = input.turnItems
    .filter(
      (item) =>
        item.threadId === input.rootThreadId &&
        item.runId === input.rootRunId &&
        COUNTED_TOOL_CALL_TYPES.has(item.type),
    )
    .toSorted((left, right) => left.ordinal - right.ordinal);
  const positioned: Array<{ readonly item: OrchestrationV2TurnItem; readonly position: number }> =
    [];
  for (const item of countedItems) {
    if (state.toolCallPositions.has(item.id)) continue;
    const position = state.toolCallPositions.size + 1;
    const settled = item.status === "completed" || item.status === "failed";
    state.toolCallPositions.set(item.id, settled ? "settled" : position);
    positioned.push({ item, position });
  }
  if (state.role === "interactive") {
    const completedIntervals =
      positioned.length === 0
        ? 0
        : Math.floor((positioned.length - 1) / INTERACTIVE_CHECK_INTERVAL);
    const windowStart = completedIntervals * INTERACTIVE_CHECK_INTERVAL;
    if (windowStart >= state.limits.maxToolCalls) {
      state.windowStart = state.limits.maxToolCalls;
      state.nextToolCheck = state.limits.maxToolCalls;
    } else {
      state.windowStart = windowStart;
      state.nextToolCheck = Math.min(
        windowStart + INTERACTIVE_CHECK_INTERVAL,
        state.limits.maxToolCalls,
      );
    }
  }
  for (const { item, position } of positioned) {
    if (item.status !== "completed" && item.status !== "failed") continue;
    const errorSignature = extractToolItemErrorSignature(item);
    recordSettledSample(
      state,
      position,
      errorSignature === undefined ? toolInputKey(item) : null,
      errorSignature !== undefined,
    );
    if (item.providerTurnId !== null && state.completedRootTurnIds.has(item.providerTurnId)) {
      continue;
    }
    if (errorSignature === undefined) {
      state.failuresBySignature.clear();
    } else if (state.settings.thrashBreakerEnabled) {
      recordFailure(state, item, errorSignature);
    }
  }
}

export function stepRunLoopGuard(
  state: RunLoopGuardState,
  input: {
    readonly event: ProviderAdapter.ProviderAdapterV2Event;
    readonly attemptId: RunAttemptId;
    readonly rootThreadId: ThreadId;
    readonly rootRunId: RunId;
    readonly rootProviderThreadId: ProviderThreadId;
  },
): RunLoopAbortDecision | null {
  if (!state.settings.enabled || state.abortedDecision !== null) {
    return null;
  }

  const { event } = input;

  if (event.type === "provider_turn.updated") {
    const isRootTurn =
      event.providerTurn.runAttemptId === input.attemptId ||
      event.providerTurn.providerThreadId === input.rootProviderThreadId;
    if (!isRootTurn) {
      return null;
    }

    if (!state.seenRootTurnIds.has(event.providerTurn.id)) {
      state.seenRootTurnIds.add(event.providerTurn.id);
      if (state.settings.enabled && state.seenRootTurnIds.size > state.limits.maxTurns) {
        return recordAbort(state, {
          code: "turn_cap_exceeded",
          role: state.role,
          observedCount: state.seenRootTurnIds.size,
          limit: state.limits.maxTurns,
          reason: `Run aborted by loop guard (${state.role} turn cap: ${state.seenRootTurnIds.size}/${state.limits.maxTurns} turns).`,
        });
      }
    }

    if (
      event.providerTurn.status === "completed" &&
      !state.completedRootTurnIds.has(event.providerTurn.id)
    ) {
      state.completedRootTurnIds.add(event.providerTurn.id);
      state.failuresBySignature.clear();
    }
    return null;
  }

  if (event.type !== "turn_item.updated") {
    return null;
  }

  const item = event.turnItem;
  if (item.threadId !== input.rootThreadId || item.runId !== input.rootRunId) {
    return null;
  }
  if (!COUNTED_TOOL_CALL_TYPES.has(item.type)) {
    return null;
  }

  let position = state.toolCallPositions.get(item.id);
  if (position === "settled") return null;
  if (position === undefined) {
    position = state.toolCallPositions.size + 1;
    state.toolCallPositions.set(item.id, position);
    if (position > state.nextToolCheck) {
      const limit = state.nextToolCheck;
      const atHardLimit = limit === state.limits.maxToolCalls;
      const distinctInputs = new Set<string>();
      let failedCount = 0;
      for (const entry of state.recentSettled) {
        if (entry.inputKey !== null) distinctInputs.add(entry.inputKey);
        if (entry.failed) failedCount += 1;
      }
      const windowSize = Math.max(1, limit - state.windowStart);
      const lowDistinctSuccesses = distinctInputs.size <= PROGRESS_SAMPLE_SIZE / 2;
      const tooFewSettled = state.settledInWindow <= windowSize / 2;
      if (atHardLimit || lowDistinctSuccesses || tooFewSettled) {
        const useUnsettledReason =
          tooFewSettled &&
          (!lowDistinctSuccesses || state.recentSettled.length < PROGRESS_SAMPLE_SIZE);
        return recordAbort(state, {
          code: "tool_call_cap_exceeded",
          role: state.role,
          observedCount: position,
          limit,
          reason: atHardLimit
            ? `Run aborted by loop guard (${state.role} tool-call cap: ${position}/${limit} tool calls).`
            : useUnsettledReason
              ? `Run paused after ${limit} tool calls. Only ${state.settledInWindow} of the last ${windowSize} calls settled (${distinctInputs.size} succeeded with distinct inputs).`
              : `Run paused after ${limit} tool calls. Only ${distinctInputs.size} of the last ${state.recentSettled.length} settled calls succeeded with distinct inputs${failedCount > 0 ? ` (${failedCount} failed)` : ""}.`,
        });
      }
      state.windowStart = limit;
      state.settledInWindow = 0;
      state.recentSettled.length = 0;
      state.nextToolCheck = Math.min(limit + INTERACTIVE_CHECK_INTERVAL, state.limits.maxToolCalls);
    }
  }

  if (item.status !== "completed" && item.status !== "failed") {
    return null;
  }
  state.toolCallPositions.set(item.id, "settled");

  const errorSignature = extractToolItemErrorSignature(item);
  recordSettledSample(
    state,
    position,
    errorSignature === undefined ? toolInputKey(item) : null,
    errorSignature !== undefined,
  );
  if (errorSignature === undefined) {
    state.failuresBySignature.clear();
    return null;
  }
  if (!state.settings.thrashBreakerEnabled) return null;

  const failureCount = recordFailure(state, item, errorSignature);
  if (failureCount === null || failureCount < state.settings.identicalErrorThreshold) {
    return null;
  }
  const summary = errorSignature.replace(
    /\[(input|title)=([0-9a-f]{12})[0-9a-f]{52}\]/u,
    "[$1=$2]",
  );
  return recordAbort(state, {
    code: "thrash_circuit_breaker",
    role: state.role,
    observedCount: failureCount,
    limit: state.settings.identicalErrorThreshold,
    errorSignature,
    reason: `Run aborted by thrash circuit breaker (${state.role} hit ${failureCount} matching tool failures without progress: ${summary}).`,
  });
}
