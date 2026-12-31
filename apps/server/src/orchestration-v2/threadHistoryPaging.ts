import { NonNegativeInt, type ThreadId, type TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  isProviderNativeSubagentThread,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  findTerminalTurnFoldAssistantIndex,
  selectRetainedTurnFoldAssistantIds,
  selectTurnFoldSteerAnswerIds,
  turnItemFoldReplyEntry,
  type TurnFoldReplyEntry,
} from "@t3tools/shared/turnFoldReplies";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { estimateJsonBytes, estimateSerializedBytes, jsonStringBytes } from "./LiveStreamBudget.ts";

/**
 * Every window stops at the byte budget. A window that holds a user turn also
 * stops at `maxUserTurns` or `maxTurnItems` rows, which keeps ordinary turns
 * whole (V1 kept 500 activities). Any other window, such as an agent-driven
 * thread or the inside of one very long turn, stops at `maxItems` rows.
 */
export const THREAD_HISTORY_PAGE_POLICY = {
  maxUserTurns: 10,
  maxItems: 75,
  maxTurnItems: 500,
  maxEncodedBytes: 1_048_576,
  trimUnmatchedTurn: true,
} as const;

export const THREAD_HISTORY_INLINE_WORK_ITEM_LIMIT = 150;

/**
 * Folding reads every item of a run. A run past this size stays unfolded, like a live or stopped
 * one, so opening its thread reads only the window.
 */
export const THREAD_HISTORY_MAX_FOLDED_RUN_ITEMS = 20_000;

/** A long turn's prompt joins the opening window only when it fits in this share of its budget. */
export const THREAD_HISTORY_DETACHED_PROMPT_MAX_BYTES =
  THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes / 4;

export const OLDER_THREAD_USER_TURN_LIMIT = 40;

export const THREAD_HISTORY_MAX_RAW_TURNS = 150;

export const OLDER_THREAD_HISTORY_PAGE_POLICY = {
  maxUserTurns: OLDER_THREAD_USER_TURN_LIMIT,
  maxItems: 150,
  maxTurnItems: 1_000,
  maxRawTurns: 300,
  maxEncodedBytes: 2 * 1_048_576,
} as const;

export function isConversationHistoryItem(item: Pick<OrchestrationV2TurnItem, "type">): boolean {
  return !["command_execution", "reasoning", "file_change", "dynamic_tool"].includes(item.type);
}

/**
 * A jump to an entry far back loads every row on the way, and the client shows none of
 * them until the entry arrives. Its pages are bounded by size alone, since each extra
 * page is a round trip that reads the thread again.
 */
const THREAD_HISTORY_JUMP_PAGE_POLICY = {
  maxRawTurns: Number.POSITIVE_INFINITY,
  maxItems: 4_000,
  maxEncodedBytes: 8 * 1_048_576,
} as const;

export const THREAD_HISTORY_SNAPSHOT_ROW_LIMIT = THREAD_HISTORY_PAGE_POLICY.maxItems + 2;
/** The snapshot query's row limit once the history has a user turn. */
export const THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT = THREAD_HISTORY_PAGE_POLICY.maxTurnItems + 2;

const THREAD_HISTORY_CURSOR_MAX_LENGTH = 4_096;

export type ThreadHistoryPagePolicy = {
  readonly maxUserTurns?: number | undefined;
  readonly maxItems: number;
  /** Defaults to `maxItems`. */
  readonly maxTurnItems?: number | undefined;
  /** Defaults to `THREAD_HISTORY_MAX_RAW_TURNS`. */
  readonly maxRawTurns?: number | undefined;
  readonly maxEncodedBytes: number;
  /** Trim to `maxItems` when a turn-bounded window ends before reaching a user turn (cold open). */
  readonly trimUnmatchedTurn?: boolean | undefined;
};

export type DeferredWorkMode = "work" | "turn";

export function normalizeDeferredWorkMode(
  deferWork: boolean | DeferredWorkMode | undefined,
): DeferredWorkMode | undefined {
  if (deferWork === true || deferWork === "work") return "work";
  if (deferWork === "turn") return "turn";
  return undefined;
}

const ThreadHistoryCursorPayloadSchema = Schema.Struct({
  v: Schema.Literal(1),
  seq: NonNegativeInt,
  st: Schema.NonEmptyString,
  si: Schema.NonEmptyString,
  p: NonNegativeInt,
  o: Schema.optionalKey(NonNegativeInt),
  inclusive: Schema.optionalKey(Schema.Boolean),
  dt: Schema.optionalKey(Schema.Boolean),
  ds: Schema.optionalKey(Schema.Boolean),
});

export type ThreadHistoryCursorPayload = typeof ThreadHistoryCursorPayloadSchema.Type;

const decodeThreadHistoryCursorJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(ThreadHistoryCursorPayloadSchema),
);

type AssistantMessagePhase = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "assistant_message" }
>["phase"];

type HistoryRow = Pick<
  OrchestrationV2ProjectedTurnItem,
  "position" | "visibility" | "sourceThreadId" | "sourceItemId"
> & {
  readonly item: Pick<OrchestrationV2TurnItem, "type"> & {
    readonly id?: string;
    readonly messageId?: string;
    readonly inputIntent?: string;
    readonly createdBy?: string;
    readonly runId?: string | null;
    readonly status?: OrchestrationV2TurnItem["status"];
    readonly parentItemId?: string | null;
    readonly ordinal?: number;
    readonly runStatus?: string | undefined;
    readonly attemptId?: string | null | undefined;
    readonly attemptStatus?: string | null | undefined;
    readonly persistentOutput?: boolean;
    readonly deferredWork?: OrchestrationV2TurnItem["deferredWork"];
    readonly text?: string | undefined;
    readonly phase?: AssistantMessagePhase | undefined;
    readonly delivery?: string | undefined;
    readonly streaming?: boolean | undefined;
    readonly attachments?: ReadonlyArray<unknown> | undefined;
    readonly hasAttachments?: boolean | undefined;
    readonly toolName?: string | null | undefined;
    readonly hasQuestionAnswer?: boolean | undefined;
    readonly questionAnswer?: unknown;
    readonly input?: unknown;
    readonly isWorkspacePreparation?: boolean | undefined;
    /** Fold planning has not read `toolName` or `isWorkspacePreparation` for this work row. */
    readonly workDetailsUnread?: boolean | undefined;
    readonly isWorkflowSubagent?: boolean | undefined;
  };
};
/** What a caller that passes only the newest part of a history knows about the rows it left out. */
export type ThreadHistoryPrefix = {
  readonly hasUserTurn: boolean;
  /** True when any human user message (including a steer) lies among the rows left out. */
  readonly hasHumanUserMessage?: boolean | undefined;
  /** Runs that have a user message or notification among the rows left out. */
  readonly startedRuns: ReadonlySet<string>;
};

export type SelectTimelinePageResult<Row extends HistoryRow = OrchestrationV2ProjectedTurnItem> = {
  readonly items: ReadonlyArray<Row>;
  readonly nextCursor: string | null;
  readonly hasMoreHistory: boolean;
  readonly hasEarlierUserMessage?: true;
  /**
   * Set with `prefix`: the oldest row the selection read, which can be older than `items[0]`.
   * The page is the same as on the full history only when a row lies before this one.
   */
  readonly oldestScanned?: Row | undefined;
};

export type BoundedProjectionResult = {
  readonly projection: OrchestrationV2ThreadProjection;
  readonly historyCursor: string | null;
  readonly hasMoreHistory: boolean;
  readonly latestLocalTurnOrdinal: number | null;
  /** Loads the rows between a detached prompt and the window after it. */
  readonly historyGapCursor?: string;
};

/** The newest user turn's prompt, read apart from a window that starts after it. */
export type DetachedPrompt = {
  readonly item: OrchestrationV2TurnItem;
  /** Rows come before the prompt. */
  readonly hasEarlier: boolean;
};

export class InvalidThreadHistoryCursorError extends Schema.TaggedError<InvalidThreadHistoryCursorError>()(
  "InvalidThreadHistoryCursorError",
  {},
) {
  override get message(): string {
    return "Invalid thread history cursor.";
  }
}

// Objects take the cached size, so shared items are measured once across pages.
function bytesOfJson(value: unknown): number {
  return value !== null && typeof value === "object"
    ? estimateSerializedBytes(value)
    : estimateJsonBytes(value);
}

export function projectedRowEncodedBytes(row: HistoryRow): number {
  // Size nested objects (especially `row.item`) via `estimateSerializedBytes` so shallow row
  // clones (e.g. renumbered positions) and double-charged local snapshots reuse cached item sizes.
  if ("toJSON" in row && typeof (row as { toJSON?: unknown }).toJSON === "function") {
    return estimateSerializedBytes(row);
  }
  let total = 2;
  let first = true;
  const record = row as Record<string, unknown>;
  for (const key in record) {
    if (!Object.hasOwn(record, key)) continue;
    const entry = record[key];
    if (entry === undefined || typeof entry === "function" || typeof entry === "symbol") continue;
    if (!first) total += 1;
    first = false;
    total += jsonStringBytes(key) + 1 + bytesOfJson(entry);
  }
  return total;
}

/** Charge local items twice because bounded snapshots also include projection.turnItems; inherited rows appear only once. */
export function projectedRowBoundedSnapshotEncodedBytes(
  row: OrchestrationV2ProjectedTurnItem,
  threadId: ThreadId | string,
): number {
  const rowBytes = projectedRowEncodedBytes(row);
  if (row.visibility === "local" || String(row.sourceThreadId) === String(threadId)) {
    return rowBytes + estimateSerializedBytes(row.item);
  }
  return rowBytes;
}

function renumberPositions<Row extends HistoryRow>(items: ReadonlyArray<Row>): Row[] {
  return items.map((row, position) => (row.position === position ? row : { ...row, position }));
}

function encodeCursorPayload(payload: ThreadHistoryCursorPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function encodeThreadHistoryCursor(input: {
  readonly snapshotSequence: number;
  readonly sourceThreadId: ThreadId | string;
  readonly sourceItemId: TurnItemId | string;
  readonly position: number;
  readonly ordinal?: number | undefined;
  readonly inclusive?: boolean;
  readonly deferredTurn?: boolean;
  readonly deferredSubagents?: boolean | undefined;
}): string {
  return encodeCursorPayload({
    v: 1,
    seq: input.snapshotSequence,
    st: String(input.sourceThreadId),
    si: String(input.sourceItemId),
    p: input.position,
    ...(input.ordinal === undefined ? {} : { o: input.ordinal }),
    ...(input.inclusive ? { inclusive: true } : {}),
    ...(input.deferredTurn ? { dt: true } : {}),
    ...(input.deferredTurn && input.deferredSubagents !== undefined
      ? { ds: input.deferredSubagents }
      : {}),
  });
}

export function decodeThreadHistoryCursor(cursor: string): ThreadHistoryCursorPayload {
  if (cursor.length === 0 || cursor.length > THREAD_HISTORY_CURSOR_MAX_LENGTH) {
    throw new InvalidThreadHistoryCursorError();
  }
  try {
    const json = Buffer.from(cursor, "base64url").toString("utf8");
    return decodeThreadHistoryCursorJson(json);
  } catch {
    throw new InvalidThreadHistoryCursorError();
  }
}

function isThreadHistoryTurnStart(item: HistoryRow["item"]): boolean {
  return (
    item.type === "user_message" &&
    (item.inputIntent === "turn_start" || item.inputIntent === "queued_turn")
  );
}

export const DEFERRED_WORK_ITEM_TYPES = [
  "command_execution",
  "reasoning",
  "file_change",
  "file_search",
  "web_search",
  "dynamic_tool",
] as const;

/** Items whose node, once finished, repeats what the item says. */
export const STEP_NODE_ITEM_TYPES = [...DEFERRED_WORK_ITEM_TYPES, "assistant_message"] as const;

const STEP_NODE_ITEM_TYPE_SET: ReadonlySet<string> = new Set(STEP_NODE_ITEM_TYPES);

export const isStepNodeItem = (item: { readonly type: string }): boolean =>
  STEP_NODE_ITEM_TYPE_SET.has(item.type);

function isDeferrableWorkItem(item: HistoryRow["item"]): boolean {
  return (
    item.status === "completed" &&
    item.persistentOutput !== true &&
    DEFERRED_WORK_ITEM_TYPES.some((type) => type === item.type)
  );
}

/** A row that folds when its run is not blocked and its group is large enough. */
export function isFoldableWorkItem(item: HistoryRow["item"]): boolean {
  return (
    item.runId != null &&
    (item.runStatus === "completed" || item.attemptStatus === "superseded") &&
    isDeferrableWorkItem(item)
  );
}

/** A turn row beyond work items that v2 deferral can fold inside a completed run. */
export function isFoldableTurnItemCandidate(item: HistoryRow["item"]): boolean {
  return (
    item.runId != null &&
    item.runStatus === "completed" &&
    item.attemptStatus !== "superseded" &&
    (item.type === "assistant_message" || item.type === "subagent" || item.type === "checkpoint")
  );
}

function isTerminalSubagentStatus(status: OrchestrationV2TurnItem["status"] | undefined): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted"
  );
}

function itemHasAttachments(item: HistoryRow["item"]): boolean {
  return item.hasAttachments === true || (item.attachments?.length ?? 0) > 0;
}

function isBlankSettledAssistantItem(item: HistoryRow["item"]): boolean {
  return (
    item.type === "assistant_message" &&
    item.streaming !== true &&
    !itemHasAttachments(item) &&
    !/\S/.test(item.text ?? "")
  );
}

function isWithdrawnAssistantItem(item: HistoryRow["item"]): boolean {
  return (
    item.type === "assistant_message" &&
    item.status === "cancelled" &&
    (item.text?.length ?? 0) === 0 &&
    !itemHasAttachments(item)
  );
}

const WORKSPACE_PREPARATION_INPUT = "Preparing workspace";

function isWorkspacePreparationItem(item: HistoryRow["item"]): boolean {
  return (
    item.isWorkspacePreparation === true ||
    (item.type === "command_execution" && item.input === WORKSPACE_PREPARATION_INPUT)
  );
}

function rowToTurnFoldReplyEntry(row: HistoryRow): TurnFoldReplyEntry | null {
  const { item } = row;
  if (
    item.workDetailsUnread === true &&
    (item.type === "dynamic_tool" || item.type === "command_execution")
  ) {
    return { kind: "work", unread: true };
  }
  if (item.type === "user_message") {
    return item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer"
      ? { kind: "steer" }
      : null;
  }
  if (item.type === "assistant_message") {
    if (isWithdrawnAssistantItem(item) || isBlankSettledAssistantItem(item)) return null;
    return {
      kind: "assistant",
      id: String(row.sourceItemId),
      text: item.text ?? "",
      ...(item.phase === undefined ? {} : { phase: item.phase }),
      ...(item.delivery === "async" ? { delivery: "async" as const } : {}),
    };
  }
  if (
    item.type === "checkpoint" ||
    item.type === "system_notice" ||
    item.type === "todo_list" ||
    isWorkspacePreparationItem(item)
  ) {
    return null;
  }
  if (item.type === "user_input_request") {
    return item.hasQuestionAnswer === true || item.questionAnswer !== undefined
      ? { kind: "question-answer" }
      : { kind: "interactive-pause" };
  }
  return turnItemFoldReplyEntry(item);
}

export type DeferredWorkGroup<Row extends HistoryRow> = {
  readonly anchor: Row;
  readonly rows: ReadonlyArray<Row>;
  readonly deferredTurn: boolean;
  readonly deferredSubagents: boolean;
  readonly hasDeferredTurnContent: boolean;
};

type CompletedRunTurnFoldInfo<Row extends HistoryRow> = {
  readonly indexByRow: ReadonlyMap<Row, number>;
  readonly hasStreamingAssistant: boolean;
  readonly hasLiveSubagent: boolean;
  readonly hasTerminalAssistant: boolean;
  readonly terminalAssistantIndex: number;
  readonly retainedAssistantIds: ReadonlySet<string>;
};

function computeCompletedRunTurnFoldInfo<Row extends HistoryRow>(
  items: ReadonlyArray<Row>,
  blocked: ReadonlySet<string>,
  turnFoldRunKeys?: ReadonlySet<string>,
  onUnreadRow?: (row: Row) => void,
): ReadonlyMap<string, CompletedRunTurnFoldInfo<Row>> {
  const rowsByRunKey = new Map<string, Row[]>();
  for (const row of items) {
    const { item } = row;
    if (item.runId == null || item.runStatus !== "completed" || blocked.has(item.runId)) continue;
    const key = `${row.sourceThreadId}:${item.runId}`;
    if (turnFoldRunKeys !== undefined && !turnFoldRunKeys.has(key)) continue;
    const list = rowsByRunKey.get(key);
    if (list) list.push(row);
    else rowsByRunKey.set(key, [row]);
  }
  const infoByRunKey = new Map<string, CompletedRunTurnFoldInfo<Row>>();
  for (const [key, runRows] of rowsByRunKey) {
    const indexByRow = new Map<Row, number>();
    let hasStreamingAssistant = false;
    let hasLiveSubagent = false;
    let hasNonBlankAsyncAssistant = false;
    let terminalBlankFallbackIndex = -1;
    const replyEntries: TurnFoldReplyEntry[] = [];
    const replyEntryRowIndex: number[] = [];
    const finalAnswerIds: string[] = [];
    for (let index = 0; index < runRows.length; index += 1) {
      const row = runRows[index]!;
      const { item } = row;
      indexByRow.set(row, index);
      if (item.type === "assistant_message") {
        if (item.streaming === true) hasStreamingAssistant = true;
        if (item.phase === "final_answer") finalAnswerIds.push(String(row.sourceItemId));
        if (!isWithdrawnAssistantItem(item)) {
          if (item.delivery === "async") {
            if (!isBlankSettledAssistantItem(item)) hasNonBlankAsyncAssistant = true;
          } else {
            terminalBlankFallbackIndex = index;
          }
        }
      } else if (item.type === "subagent" && !isTerminalSubagentStatus(item.status)) {
        hasLiveSubagent = true;
      }
      const replyEntry = rowToTurnFoldReplyEntry(row);
      if (replyEntry !== null) {
        replyEntries.push(replyEntry);
        replyEntryRowIndex.push(index);
      }
    }
    const terminalReplyEntryIndex = findTerminalTurnFoldAssistantIndex(replyEntries);
    const terminalNonBlankIndex =
      terminalReplyEntryIndex >= 0 ? replyEntryRowIndex[terminalReplyEntryIndex]! : -1;
    const hasTerminalAssistant =
      terminalNonBlankIndex >= 0 || (!hasNonBlankAsyncAssistant && terminalBlankFallbackIndex >= 0);
    const terminalAssistantIndex =
      terminalNonBlankIndex >= 0
        ? terminalNonBlankIndex
        : !hasNonBlankAsyncAssistant && terminalBlankFallbackIndex >= 0
          ? terminalBlankFallbackIndex
          : runRows.length;
    const onUnread =
      onUnreadRow === undefined
        ? undefined
        : (entry: TurnFoldReplyEntry) =>
            onUnreadRow(runRows[replyEntryRowIndex[replyEntries.indexOf(entry)]!]!);
    const retainedAssistantIds = new Set(
      selectRetainedTurnFoldAssistantIds(replyEntries, onUnread),
    );
    if (hasTerminalAssistant) {
      retainedAssistantIds.add(String(runRows[terminalAssistantIndex]!.sourceItemId));
    }
    for (const id of finalAnswerIds) retainedAssistantIds.add(id);
    for (const id of selectTurnFoldSteerAnswerIds(replyEntries, {
      includeConfirmingReply: true,
      onUnread,
    })) {
      retainedAssistantIds.add(id);
    }
    infoByRunKey.set(key, {
      indexByRow,
      hasStreamingAssistant,
      hasLiveSubagent,
      hasTerminalAssistant,
      terminalAssistantIndex,
      retainedAssistantIds,
    });
  }
  return infoByRunKey;
}

function blockedTurnFoldRunIds<Row extends HistoryRow>(
  items: ReadonlyArray<Row>,
  unfoldedRunIds: ReadonlySet<string> = new Set(),
): ReadonlySet<string> {
  return new Set([
    ...unfoldedRunIds,
    ...items.flatMap(({ item }) =>
      item.runId != null &&
      (((item.type === "run_interrupt_request" || item.type === "run_interrupt_result") &&
        item.status !== "cancelled") ||
        (item.type === "error" && item.status === "failed" && item.parentItemId == null))
        ? [item.runId]
        : [],
    ),
  ]);
}

export type TurnFoldCandidateRun = {
  readonly key: string;
  readonly sourceThreadId: ThreadId;
  readonly runId: string;
};

/**
 * Selects only the completed runs that need turn-fold classification metadata to plan a page
 * from lightweight identity/ordering rows, avoiding loading reply bodies for runs outside the page.
 */
export function selectTurnFoldCandidateRuns<Row extends HistoryRow>(input: {
  readonly items: ReadonlyArray<Row>;
  readonly cursor: string;
  readonly policy: ThreadHistoryPagePolicy;
  readonly inlineLimit?: number | undefined;
  readonly retainEntryId?: string | undefined;
  readonly prefix?: ThreadHistoryPrefix | undefined;
  readonly unfoldedRunIds?: ReadonlySet<string> | undefined;
}): ReadonlyArray<TurnFoldCandidateRun> {
  const cursorEnd = findCursorEndIndex(input.items, decodeThreadHistoryCursor(input.cursor));
  if (cursorEnd <= 0) return [];
  const inlineLimit = input.inlineLimit ?? THREAD_HISTORY_INLINE_WORK_ITEM_LIMIT;
  const blocked = blockedTurnFoldRunIds(input.items, input.unfoldedRunIds);
  const segments = new Map<string, number>();
  const groups = new Map<
    string,
    {
      readonly runKey: string;
      readonly sourceThreadId: ThreadId;
      readonly runId: string;
      readonly rows: Row[];
    }
  >();
  for (const row of input.items) {
    const { item } = row;
    if (item.runId == null) continue;
    const runKey = `${row.sourceThreadId}:${item.runId}`;
    if (item.type === "user_message") segments.set(runKey, (segments.get(runKey) ?? 0) + 1);
    if (blocked.has(item.runId)) continue;
    if (!isFoldableWorkItem(item) && !isFoldableTurnItemCandidate(item)) continue;
    const key = `${runKey}:${segments.get(runKey) ?? 0}:${item.attemptId ?? ""}`;
    const group = groups.get(key);
    if (group) group.rows.push(row);
    else {
      groups.set(key, {
        runKey,
        sourceThreadId: row.sourceThreadId,
        runId: item.runId,
        rows: [row],
      });
    }
  }
  const potentiallyOmitted = new Set<Row>();
  const foldableTurnRuns = new Map<string, TurnFoldCandidateRun>();
  for (const group of groups.values()) {
    const anchorIndex = group.rows.findIndex((row) => isFoldableWorkItem(row.item));
    if (anchorIndex < 0) continue;
    const rows = anchorIndex === 0 ? group.rows : group.rows.slice(anchorIndex);
    if (rows.length <= inlineLimit) continue;
    let hasTurnCandidate = false;
    for (let i = 1; i < rows.length; i += 1) {
      const row = rows[i]!;
      if (
        input.retainEntryId === undefined ||
        (row.sourceItemId !== input.retainEntryId && row.item.messageId !== input.retainEntryId)
      ) {
        potentiallyOmitted.add(row);
      }
      if (isFoldableTurnItemCandidate(row.item)) hasTurnCandidate = true;
    }
    if (hasTurnCandidate && !foldableTurnRuns.has(group.runKey)) {
      foldableTurnRuns.set(group.runKey, {
        key: group.runKey,
        sourceThreadId: group.sourceThreadId,
        runId: group.runId,
      });
    }
  }
  if (foldableTurnRuns.size === 0) return [];

  const candidates = input.items.slice(0, cursorEnd);
  const turnStarts = threadHistoryTurnStarts(
    candidates.map((row) => row.item),
    input.prefix?.startedRuns,
  );
  const turnLimit =
    input.prefix?.hasUserTurn === true ||
    candidates.some((row) => isThreadHistoryUserTurn(row.item))
      ? input.policy.maxUserTurns
      : undefined;
  const maxItems =
    turnLimit === undefined
      ? input.policy.maxItems
      : (input.policy.maxTurnItems ?? input.policy.maxItems);
  const maxRawTurns = input.policy.maxRawTurns ?? THREAD_HISTORY_MAX_RAW_TURNS;

  const selected: TurnFoldCandidateRun[] = [];
  const selectedKeys = new Set<string>();
  const selectRun = (row: Row | undefined) => {
    if (row?.item.runId == null) return;
    const runKey = `${row.sourceThreadId}:${row.item.runId}`;
    const candidate = foldableTurnRuns.get(runKey);
    if (candidate !== undefined && !selectedKeys.has(runKey)) {
      selectedKeys.add(runKey);
      selected.push(candidate);
    }
  };
  // Include the cursor row's run if it can fold so callers checking whether the cursor row survived agree.
  selectRun(input.items[cursorEnd]);
  let definitelyKept = 0;
  let userTurns = 0;
  let rawTurns = 0;
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const row = candidates[index]!;
    if (
      definitelyKept > 0 &&
      (definitelyKept >= maxItems ||
        (turnLimit !== undefined && (userTurns >= turnLimit || rawTurns >= maxRawTurns)))
    ) {
      break;
    }
    selectRun(row);
    if (!potentiallyOmitted.has(row)) definitelyKept += 1;
    if (isThreadHistoryUserTurn(row.item)) userTurns += 1;
    if (turnStarts[index]) rawTurns += 1;
  }
  return selected;
}

export function planDeferredWorkGroups<Row extends HistoryRow>(
  items: ReadonlyArray<Row>,
  options?: {
    readonly inlineLimit?: number | undefined;
    readonly mode?: DeferredWorkMode | undefined;
    readonly latestStartedRunId?: string | null | undefined;
    readonly subagentMode?: "normal" | "include" | "exclude" | undefined;
    readonly turnFoldRunKeys?: ReadonlySet<string> | undefined;
    readonly unfoldedRunIds?: ReadonlySet<string> | undefined;
    /** Called for each row with `workDetailsUnread` whose details could change the plan. */
    readonly onUnreadWorkRow?: ((row: Row) => void) | undefined;
  },
): ReadonlyArray<DeferredWorkGroup<Row>> {
  const inlineLimit = options?.inlineLimit ?? THREAD_HISTORY_INLINE_WORK_ITEM_LIMIT;
  const mode = options?.mode ?? "work";
  const latestStartedRunId = options?.latestStartedRunId ?? null;
  const subagentMode = options?.subagentMode ?? "normal";
  const blocked = blockedTurnFoldRunIds(items, options?.unfoldedRunIds);
  const runInfoByKey =
    mode === "turn"
      ? computeCompletedRunTurnFoldInfo(
          items,
          blocked,
          options?.turnFoldRunKeys,
          options?.onUnreadWorkRow,
        )
      : undefined;
  const segments = new Map<string, number>();
  const groups = new Map<string, Row[]>();
  for (const row of items) {
    const item = row.item;
    if (item.runId == null) continue;
    const runKey = `${row.sourceThreadId}:${item.runId}`;
    if (item.type === "user_message") segments.set(runKey, (segments.get(runKey) ?? 0) + 1);
    if (blocked.has(item.runId)) continue;
    let eligible = isFoldableWorkItem(item);
    if (!eligible && mode === "turn" && item.attemptStatus !== "superseded") {
      const runInfo = runInfoByKey?.get(runKey);
      const rowIndex = runInfo?.indexByRow.get(row);
      if (
        runInfo !== undefined &&
        !runInfo.hasStreamingAssistant &&
        rowIndex !== undefined &&
        rowIndex < runInfo.terminalAssistantIndex
      ) {
        if (item.type === "assistant_message") {
          eligible =
            item.status === "completed" &&
            item.streaming !== true &&
            item.delivery !== "async" &&
            !itemHasAttachments(item) &&
            !runInfo.retainedAssistantIds.has(String(row.sourceItemId));
        } else if (item.type === "subagent") {
          eligible =
            subagentMode === "exclude"
              ? false
              : subagentMode === "include"
                ? item.isWorkflowSubagent !== true
                : !runInfo.hasLiveSubagent &&
                  isTerminalSubagentStatus(item.status) &&
                  item.isWorkflowSubagent !== true &&
                  (latestStartedRunId === null || item.runId !== latestStartedRunId);
        } else if (item.type === "checkpoint") {
          eligible = runInfo.hasTerminalAssistant;
        }
      }
    }
    if (!eligible) continue;
    const key = `${runKey}:${segments.get(runKey) ?? 0}:${item.attemptId ?? ""}`;
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  const planned: DeferredWorkGroup<Row>[] = [];
  for (const group of groups.values()) {
    // Clients only detect `deferredWork` on work-item anchors and merge within `[anchor.ordinal, lastOrdinal]`.
    const anchorIndex = group.findIndex((row) => isFoldableWorkItem(row.item));
    if (anchorIndex < 0) continue;
    const rows = anchorIndex === 0 ? group : group.slice(anchorIndex);
    if (rows.length <= inlineLimit) continue;
    planned.push({
      anchor: rows[0]!,
      rows,
      deferredTurn: mode === "turn" && rows.some((row) => !isDeferrableWorkItem(row.item)),
      deferredSubagents: mode === "turn" && rows.some((row) => row.item.type === "subagent"),
      hasDeferredTurnContent:
        mode === "turn" &&
        rows.some((row) => row.item.type === "assistant_message" || row.item.type === "subagent"),
    });
  }
  return planned;
}

export function deferWorkHistoryRows<Row extends HistoryRow>(
  items: ReadonlyArray<Row>,
  inlineLimit = THREAD_HISTORY_INLINE_WORK_ITEM_LIMIT,
  retainEntryId?: string,
  mode: DeferredWorkMode = "work",
  latestStartedRunId?: string | null,
  turnFoldRunKeys?: ReadonlySet<string>,
  unfoldedRunIds?: ReadonlySet<string>,
): Row[] {
  const groups = planDeferredWorkGroups(items, {
    inlineLimit,
    mode,
    latestStartedRunId,
    turnFoldRunKeys,
    unfoldedRunIds,
  });
  if (groups.length === 0) return [...items];
  const omitted = new Set<Row>();
  const anchors = new Map<Row, Row>();
  for (const {
    anchor: first,
    rows,
    deferredTurn,
    deferredSubagents,
    hasDeferredTurnContent,
  } of groups) {
    const last = rows.at(-1)!;
    for (const row of rows.slice(1)) {
      if (
        retainEntryId === undefined ||
        (row.sourceItemId !== retainEntryId && row.item.messageId !== retainEntryId)
      ) {
        omitted.add(row);
      }
    }
    const deferredTurnMarker =
      hasDeferredTurnContent &&
      rows
        .slice(1)
        .some(
          (row) =>
            omitted.has(row) &&
            (row.item.type === "assistant_message" || row.item.type === "subagent"),
        );
    anchors.set(first, {
      ...first,
      item: {
        ...first.item,
        deferredWork: {
          cursor: encodeThreadHistoryCursor({
            snapshotSequence: 0,
            sourceThreadId: last.sourceThreadId,
            sourceItemId: last.sourceItemId,
            position: last.item.ordinal ?? last.position,
            inclusive: true,
            ...(deferredTurn ? { deferredTurn: true, deferredSubagents } : {}),
          }),
          itemCount: rows.length,
          lastOrdinal: last.item.ordinal ?? last.position,
          ...(deferredTurnMarker ? { deferredTurn: true as const } : {}),
        },
      },
    });
  }
  return items.flatMap((row) => (omitted.has(row) ? [] : [anchors.get(row) ?? row]));
}

export function selectDeferredWorkPage<Row extends HistoryRow>(input: {
  readonly items: ReadonlyArray<Row>;
  readonly cursor: string;
  readonly throughEntryId?: string | undefined;
  readonly anchor?: Pick<HistoryRow, "sourceThreadId" | "item"> | undefined;
  readonly snapshotSequence: number;
  readonly rowEncodedBytes?: ((row: Row) => number) | undefined;
}): SelectTimelinePageResult<Row> {
  const cursor = decodeThreadHistoryCursor(input.cursor);
  const end = findCursorEndIndex(input.items, cursor);
  const anchorIndex = input.items.findIndex((row) => row.sourceItemId === input.throughEntryId);
  const anchor = anchorIndex >= 0 ? input.items[anchorIndex]! : input.anchor;
  const start = anchorIndex >= 0 ? anchorIndex : 0;
  if (anchorIndex >= 0 && anchorIndex >= end) throw new InvalidThreadHistoryCursorError();
  let items: ReadonlyArray<Row>;
  // Honor the cursor's issued subagent deferral flag rather than the moving latest run,
  // so undoing a newer run cannot drop subagent rows omitted when this cursor was issued.
  const deferredSubagents = cursor.dt === true ? cursor.ds !== false : undefined;
  if (anchor === undefined) {
    // Step retention deletes rows without an event, so a device can still show their fold from its
    // cache. Give it the rest of the fold's run. The device drops rows from before the fold.
    const left = input.items
      .slice(0, end)
      .filter((row) => String(row.sourceThreadId) === cursor.st);
    const runId = left.at(-1)?.item.runId;
    items = left.filter(
      (row) => row.item.runId === runId && (cursor.dt === true || isDeferrableWorkItem(row.item)),
    );
  } else if (cursor.dt === true) {
    if (anchorIndex < 0) throw new InvalidThreadHistoryCursorError();
    const anchorRow = input.items[anchorIndex]!;
    const group = planDeferredWorkGroups(input.items, {
      mode: "turn",
      inlineLimit: 0,
      subagentMode: deferredSubagents ? "include" : "exclude",
      turnFoldRunKeys:
        anchorRow.item.runId == null
          ? new Set<string>()
          : new Set([`${anchorRow.sourceThreadId}:${anchorRow.item.runId}`]),
    }).find(
      (candidate) =>
        candidate.anchor.sourceThreadId === anchorRow.sourceThreadId &&
        candidate.anchor.sourceItemId === anchorRow.sourceItemId,
    );
    if (group === undefined) throw new InvalidThreadHistoryCursorError();
    const allowed = new Set(group.rows);
    items = input.items.slice(start, end).filter((row) => allowed.has(row));
  } else {
    items = input.items
      .slice(start, end)
      .filter(
        (row) =>
          row.sourceThreadId === anchor.sourceThreadId &&
          row.item.runId === anchor.item.runId &&
          row.item.attemptId === anchor.item.attemptId &&
          isDeferrableWorkItem(row.item),
      );
  }
  return selectOlderTimelinePage({
    items,
    exclusiveEndIndex: items.length,
    snapshotSequence: input.snapshotSequence,
    rowEncodedBytes: input.rowEncodedBytes,
    policy: OLDER_THREAD_HISTORY_PAGE_POLICY,
    ...(cursor.dt === true ? { deferredTurn: true, deferredSubagents } : {}),
  });
}

/** Notifications can start wake turns when they are the run's first input; match ProjectionStore run_starts. */
function threadHistoryTurnStarts(
  items: ReadonlyArray<HistoryRow["item"]>,
  earlierRuns?: ReadonlySet<string>,
): ReadonlyArray<boolean> {
  const startedRuns = new Set<string>(earlierRuns);
  return items.map((item) => {
    if (item.type !== "user_message" && item.type !== "notification") return false;
    const firstInput = item.runId != null && !startedRuns.has(item.runId);
    if (item.runId != null) startedRuns.add(item.runId);
    return item.type === "notification" ? firstInput : isThreadHistoryTurnStart(item);
  });
}

export function isThreadHistoryUserTurn(item: HistoryRow["item"]): boolean {
  return (
    isThreadHistoryTurnStart(item) && item.type === "user_message" && item.createdBy === "user"
  );
}

export function isThreadHistoryHumanUserMessage(item: HistoryRow["item"]): boolean {
  return item.type === "user_message" && item.createdBy === "user";
}

/**
 * Always admit at least one row so oversized items cannot deadlock paging.
 */
function selectOlderTimelinePage<Row extends HistoryRow>(input: {
  readonly items: ReadonlyArray<Row>;
  readonly exclusiveEndIndex: number;
  readonly snapshotSequence: number;
  readonly policy?: ThreadHistoryPagePolicy | undefined;
  readonly rowEncodedBytes?: ((row: Row) => number) | undefined;
  readonly prefix?: ThreadHistoryPrefix | undefined;
  readonly deferredTurn?: boolean | undefined;
  readonly deferredSubagents?: boolean | undefined;
}): SelectTimelinePageResult<Row> {
  const policy: ThreadHistoryPagePolicy = input.policy ?? THREAD_HISTORY_PAGE_POLICY;
  const rowCost = input.rowEncodedBytes ?? projectedRowEncodedBytes;
  const end = Math.min(Math.max(input.exclusiveEndIndex, 0), input.items.length);
  if (end <= 0) {
    return { items: [], nextCursor: null, hasMoreHistory: false };
  }

  const selected: Row[] = [];
  let encodedBytes = 0;
  let userTurns = 0;
  let rawTurns = 0;
  const candidates = input.items.slice(0, end);
  const turnStarts = threadHistoryTurnStarts(
    candidates.map((row) => row.item),
    input.prefix?.startedRuns,
  );
  const turnLimit =
    input.prefix?.hasUserTurn === true ||
    candidates.some((row) => isThreadHistoryUserTurn(row.item))
      ? policy.maxUserTurns
      : undefined;
  const maxItems =
    turnLimit === undefined ? policy.maxItems : (policy.maxTurnItems ?? policy.maxItems);
  for (let index = end - 1; index >= 0; index -= 1) {
    const row = input.items[index]!;
    if (
      selected.length > 0 &&
      (selected.length >= maxItems ||
        (turnLimit !== undefined &&
          (userTurns >= turnLimit ||
            rawTurns >= (policy.maxRawTurns ?? THREAD_HISTORY_MAX_RAW_TURNS))))
    ) {
      break;
    }
    const rowBytes = rowCost(row);
    if (selected.length > 0 && encodedBytes + rowBytes > policy.maxEncodedBytes) break;
    selected.push(row);
    encodedBytes += rowBytes;
    if (isThreadHistoryUserTurn(row.item)) userTurns += 1;
    if (turnStarts[index]) rawTurns += 1;
  }
  // Inside a turn longer than a cold-open window, no selected row starts a user turn.
  // The snapshot query uses `maxItems` there, so cold-open selection trims to match.
  const oldestScanned = selected.at(-1);
  if (userTurns === 0 && policy.trimUnmatchedTurn === true) selected.splice(policy.maxItems);
  selected.reverse();

  const oldest = selected[0];
  const oldestIndex = oldest
    ? input.items.findIndex(
        (row) =>
          row.sourceThreadId === oldest.sourceThreadId && row.sourceItemId === oldest.sourceItemId,
      )
    : -1;
  const hasMoreHistory = oldestIndex > 0;
  const hasHumanSteer =
    hasMoreHistory &&
    userTurns === 0 &&
    selected.some((row) => isThreadHistoryHumanUserMessage(row.item));
  const hasEarlierUserMessage =
    hasMoreHistory &&
    userTurns === 0 &&
    (hasHumanSteer
      ? input.prefix?.hasUserTurn === true ||
        input.items.slice(0, oldestIndex).some((row) => isThreadHistoryUserTurn(row.item))
      : input.prefix?.hasUserTurn === true ||
        input.prefix?.hasHumanUserMessage === true ||
        input.items.slice(0, oldestIndex).some((row) => isThreadHistoryHumanUserMessage(row.item)));
  const nextCursor =
    hasMoreHistory && oldest
      ? encodeThreadHistoryCursor({
          snapshotSequence: input.snapshotSequence,
          sourceThreadId: oldest.sourceThreadId,
          sourceItemId: oldest.sourceItemId,
          position: oldest.position,
          ordinal: oldest.visibility === "local" ? oldest.item.ordinal : undefined,
          ...(input.deferredTurn === true
            ? { deferredTurn: true, deferredSubagents: input.deferredSubagents }
            : {}),
        })
      : null;

  return {
    items: renumberPositions(selected),
    nextCursor,
    hasMoreHistory,
    ...(hasEarlierUserMessage ? { hasEarlierUserMessage: true as const } : {}),
    ...(input.prefix === undefined ? {} : { oldestScanned }),
  };
}

export function selectRecentTimelineWindow(input: {
  readonly items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly snapshotSequence: number;
  readonly policy?: ThreadHistoryPagePolicy | undefined;
  readonly rowEncodedBytes?: ((row: OrchestrationV2ProjectedTurnItem) => number) | undefined;
  readonly prefix?: ThreadHistoryPrefix | undefined;
  readonly deferredTurn?: boolean | undefined;
  readonly deferredSubagents?: boolean | undefined;
}): SelectTimelinePageResult {
  return selectOlderTimelinePage({
    items: input.items,
    exclusiveEndIndex: input.items.length,
    snapshotSequence: input.snapshotSequence,
    ...(input.policy === undefined ? {} : { policy: input.policy }),
    ...(input.rowEncodedBytes === undefined ? {} : { rowEncodedBytes: input.rowEncodedBytes }),
    ...(input.prefix === undefined ? {} : { prefix: input.prefix }),
    ...(input.deferredTurn === true
      ? { deferredTurn: true, deferredSubagents: input.deferredSubagents }
      : {}),
  });
}

export function findCursorEndIndex(
  items: ReadonlyArray<HistoryRow>,
  cursor: ThreadHistoryCursorPayload,
): number {
  const byIdentity = items.findIndex(
    (row) => String(row.sourceThreadId) === cursor.st && String(row.sourceItemId) === cursor.si,
  );
  if (byIdentity !== -1) {
    return byIdentity + (cursor.inclusive ? 1 : 0);
  }
  // Rollback can hide the anchor and shift every newer row's visible position.
  const ordinal = cursor.o;
  if (ordinal !== undefined) {
    const boundary = items.findIndex(
      (row) =>
        row.visibility === "local" &&
        String(row.sourceThreadId) === cursor.st &&
        row.item.ordinal !== undefined &&
        (row.item.ordinal > ordinal ||
          (row.item.ordinal === ordinal && String(row.sourceItemId) >= cursor.si)),
    );
    return boundary === -1 ? items.length : boundary;
  }
  // Inclusive deferred cursors carry source ordinals. Older history cursors carry positions.
  const byPosition = items.findIndex((row) =>
    cursor.inclusive
      ? String(row.sourceThreadId) === cursor.st && (row.item.ordinal ?? row.position) > cursor.p
      : row.position >= cursor.p,
  );
  return byPosition === -1 ? items.length : byPosition;
}

/**
 * Older pages use `OLDER_THREAD_HISTORY_PAGE_POLICY`, and a page on the way to
 * `throughEntryId` takes the jump policy. Callers that re-bound a page must reuse
 * this policy or they drop the target again.
 */
export function olderHistoryPagePolicy<Row extends HistoryRow>(input: {
  readonly items: ReadonlyArray<Row>;
  readonly cursor: string;
  readonly policy?: ThreadHistoryPagePolicy | undefined;
  readonly throughEntryId?: string | undefined;
}): ThreadHistoryPagePolicy {
  const policy = input.policy ?? OLDER_THREAD_HISTORY_PAGE_POLICY;
  if (input.throughEntryId === undefined) return policy;
  const anchorIndex = findCursorEndIndex(input.items, decodeThreadHistoryCursor(input.cursor));
  const targetIndex = input.items.findIndex(
    (row) => (row.item.messageId ?? row.item.id) === input.throughEntryId,
  );
  if (targetIndex < 0 || targetIndex >= anchorIndex) return policy;
  // The page stops at the user turn that holds the target.
  const turns = input.items
    .slice(targetIndex, anchorIndex)
    .filter((row) => isThreadHistoryUserTurn(row.item)).length;
  return {
    ...THREAD_HISTORY_JUMP_PAGE_POLICY,
    maxUserTurns: turns + (isThreadHistoryUserTurn(input.items[targetIndex]!.item) ? 0 : 1),
  };
}

const THREAD_HISTORY_DETACHED_USER_TURN_LIMIT = 20;
/** A jump target closer to the cursor than this loads with the rows between them. */
export const THREAD_HISTORY_DETACH_MIN_ROWS = 1_000;
/** How far past a jump target its page runs. Under the page's row bound, so the page reaches back to it. */
export const THREAD_HISTORY_DETACHED_LEAD_ROWS = 350;
/** As far as turns go: the page's turn bound less the turns it keeps before the target. */
export const THREAD_HISTORY_DETACHED_LEAD_TURNS = THREAD_HISTORY_DETACHED_USER_TURN_LIMIT - 3;
/** Where the page ends when the lead does not fit. Fewer than the smallest page holds. */
export const THREAD_HISTORY_DETACHED_TRAILING_ROWS = 30;
/**
 * A stretch with no user turn pages by `maxItems`, which is a screenful. A page around a
 * jump target is the only one loaded there, so it holds what a page with a turn does.
 */
export const THREAD_HISTORY_DETACHED_PAGE_POLICY: ThreadHistoryPagePolicy = {
  ...THREAD_HISTORY_PAGE_POLICY,
  maxUserTurns: THREAD_HISTORY_DETACHED_USER_TURN_LIMIT,
  maxItems: THREAD_HISTORY_PAGE_POLICY.maxTurnItems,
  trimUnmatchedTurn: false,
};

export function selectHistoryPageFromCursor<Row extends HistoryRow>(input: {
  readonly items: ReadonlyArray<Row>;
  readonly cursor: string;
  readonly snapshotSequence: number;
  readonly policy?: ThreadHistoryPagePolicy | undefined;
  readonly rowEncodedBytes?: ((row: Row) => number) | undefined;
  readonly throughEntryId?: string | undefined;
  /** Where the page ends in `items`. Set when `items` can lack the cursor's row. */
  readonly exclusiveEndIndex?: number | undefined;
  /** Set when `items` holds only the newest part of the history. */
  readonly prefix?: ThreadHistoryPrefix | undefined;
}): SelectTimelinePageResult<Row> {
  const decoded = decodeThreadHistoryCursor(input.cursor);
  return selectOlderTimelinePage({
    items: input.items,
    exclusiveEndIndex: input.exclusiveEndIndex ?? findCursorEndIndex(input.items, decoded),
    snapshotSequence: input.snapshotSequence,
    ...(input.rowEncodedBytes === undefined ? {} : { rowEncodedBytes: input.rowEncodedBytes }),
    policy: olderHistoryPagePolicy(input),
    prefix: input.prefix,
  });
}

/**
 * Row and byte budgets can split a turn between an interrupt result and its
 * older request. Clients read a superseded result without a request as a
 * legacy steer and hide it, so a page carries the requests its results need.
 */
export function missingInterruptRequests<Row extends HistoryRow>(
  items: ReadonlyArray<Row>,
  page: ReadonlyArray<Pick<HistoryRow, "item" | "sourceThreadId" | "sourceItemId" | "position">>,
): Row[] {
  const runs = new Set<string>();
  for (const row of page) {
    if (row.item.type === "run_interrupt_result" && row.item.runId != null)
      runs.add(row.item.runId);
  }
  for (const row of page) {
    if (row.item.type === "run_interrupt_request" && row.item.runId != null)
      runs.delete(row.item.runId);
  }
  if (runs.size === 0) return [];
  return items.filter(
    (row) =>
      row.item.type === "run_interrupt_request" &&
      row.item.runId != null &&
      runs.has(row.item.runId),
  );
}

function isLocalProjectedRow(
  projection: OrchestrationV2ThreadProjection,
  row: OrchestrationV2ProjectedTurnItem,
): boolean {
  return row.visibility === "local" || String(row.sourceThreadId) === String(projection.thread.id);
}

function pendingRequestIdsOf(
  projection: Pick<OrchestrationV2ThreadProjection, "runtimeRequests">,
): ReadonlySet<string> {
  return new Set(
    projection.runtimeRequests
      .filter((request) => request.status === "pending")
      .map((request) => String(request.id)),
  );
}

// Clients build the answer panel of an open question or approval from its row,
// and a run that kept working pushes that row out of the newest turns.
function isRetainedDependency(
  item: OrchestrationV2TurnItem,
  pendingRequestIds: ReadonlySet<string>,
): boolean {
  return (
    item.type === "run_interrupt_request" ||
    ((item.type === "user_input_request" || item.type === "approval_request") &&
      pendingRequestIds.has(String(item.requestId)))
  );
}

/** Retain small requests outside the visible window; later result pages still need them for attempt/run reducers. */
function retainedInterruptRequestTurnItems(
  projection: OrchestrationV2ThreadProjection,
  visible: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): OrchestrationV2TurnItem[] {
  const visibleLocalIds = new Set<string>();
  for (const row of visible) {
    if (isLocalProjectedRow(projection, row)) {
      visibleLocalIds.add(String(row.sourceItemId));
    }
  }

  const pendingRequestIds = pendingRequestIdsOf(projection);
  const retained: OrchestrationV2TurnItem[] = [];
  for (const item of projection.turnItems) {
    if (!isRetainedDependency(item, pendingRequestIds)) {
      continue;
    }
    if (visibleLocalIds.has(String(item.id))) {
      continue;
    }
    retained.push(item);
  }
  return retained;
}

function localTurnItemsForVisibleWindow(
  projection: OrchestrationV2ThreadProjection,
  visible: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): OrchestrationV2TurnItem[] {
  return visible.filter((row) => isLocalProjectedRow(projection, row)).map((row) => row.item);
}

function compareMessageTimeAndId(
  leftTime: DateTime.Utc,
  leftId: string,
  rightTime: DateTime.Utc,
  rightId: string,
): number {
  const timeDiff = DateTime.toEpochMillis(leftTime) - DateTime.toEpochMillis(rightTime);
  if (timeDiff !== 0) return timeDiff;
  return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
}

function messagesForBoundedProjection(
  projection: OrchestrationV2ThreadProjection,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  pruneOffWindowMessages: boolean,
): OrchestrationV2ThreadProjection["messages"] {
  const retainedMessageIds = new Set<string>();
  const turnItemRunIds = new Set<string>();
  for (const item of turnItems) {
    if ("messageId" in item) {
      retainedMessageIds.add(String(item.messageId));
    }
    if (item.runId !== null) {
      turnItemRunIds.add(String(item.runId));
    }
  }

  const latestRun = projection.runs.reduce<(typeof projection.runs)[number] | null>(
    (latest, run) => (latest === null || run.ordinal > latest.ordinal ? run : latest),
    null,
  );
  const retainedRunIds = new Set<string>();
  for (const run of projection.runs) {
    const activeOrQueued =
      run.status === "preparing" ||
      run.status === "starting" ||
      run.status === "running" ||
      run.status === "waiting" ||
      run.status === "queued";
    if (run.id === latestRun?.id || activeOrQueued) {
      retainedRunIds.add(String(run.id));
      retainedMessageIds.add(String(run.userMessageId));
    }
  }

  if (!pruneOffWindowMessages) {
    return projection.messages.filter(
      (message) =>
        retainedMessageIds.has(String(message.id)) ||
        (message.runId !== null && retainedRunIds.has(String(message.runId))) ||
        message.delegatedCompletion !== undefined ||
        // Keep the workflow script outside the history window; clients use it to open the coordinator thread.
        message.workflowScript === true,
    );
  }

  const latestAssistantRunIds = new Set<string>(retainedRunIds);
  for (const providerThread of projection.providerThreads) {
    for (const task of providerThread.pendingBackgroundTasks ?? []) {
      if (task.runId !== undefined) latestAssistantRunIds.add(String(task.runId));
    }
  }
  for (const checkpoint of projection.checkpoints) {
    if (checkpoint.runId !== null) latestAssistantRunIds.add(String(checkpoint.runId));
  }
  for (const handoff of projection.contextHandoffs) {
    if (handoff.summaryMessageId !== null) {
      retainedMessageIds.add(String(handoff.summaryMessageId));
    }
  }
  for (const run of projection.runs) {
    if (run.delegatedCompletion?.delivery?.messageId !== undefined) {
      retainedMessageIds.add(String(run.delegatedCompletion.delivery.messageId));
    }
    const runId = String(run.id);
    if (!latestAssistantRunIds.has(runId) && !turnItemRunIds.has(runId)) continue;
    retainedMessageIds.add(String(run.userMessageId));
  }

  // Match ProjectionStore: latest completed reply per run by timestamp + id, so
  // sortMessagesByTurnItemOrder cannot let an older unitemized message mask a newer one.
  // Streaming messages are retained separately by the filter below.
  const latestAssistantByRun = new Map<
    string,
    OrchestrationV2ThreadProjection["messages"][number]
  >();
  let latestUser: OrchestrationV2ThreadProjection["messages"][number] | undefined;
  let firstUser: OrchestrationV2ThreadProjection["messages"][number] | undefined;
  const keepFirstUser = isProviderNativeSubagentThread(projection.thread);
  for (const message of projection.messages) {
    if (message.role === "user") {
      if (
        latestUser === undefined ||
        compareMessageTimeAndId(
          message.updatedAt,
          String(message.id),
          latestUser.updatedAt,
          String(latestUser.id),
        ) > 0
      ) {
        latestUser = message;
      }
      if (
        keepFirstUser &&
        (firstUser === undefined ||
          compareMessageTimeAndId(
            message.createdAt,
            String(message.id),
            firstUser.createdAt,
            String(firstUser.id),
          ) < 0)
      ) {
        firstUser = message;
      }
    }
    if (
      message.role === "assistant" &&
      !message.streaming &&
      message.runId !== null &&
      latestAssistantRunIds.has(String(message.runId))
    ) {
      const runId = String(message.runId);
      const current = latestAssistantByRun.get(runId);
      if (
        current === undefined ||
        compareMessageTimeAndId(
          message.createdAt,
          String(message.id),
          current.createdAt,
          String(current.id),
        ) > 0
      ) {
        latestAssistantByRun.set(runId, message);
      }
    }
  }
  if (latestUser !== undefined) {
    retainedMessageIds.add(String(latestUser.id));
  }
  if (firstUser !== undefined) {
    retainedMessageIds.add(String(firstUser.id));
  }
  for (const message of latestAssistantByRun.values()) {
    retainedMessageIds.add(String(message.id));
  }

  return projection.messages.filter(
    (message) =>
      retainedMessageIds.has(String(message.id)) ||
      message.streaming ||
      (message.role === "user" &&
        message.runId !== null &&
        latestAssistantRunIds.has(String(message.runId))) ||
      message.workflowScript === true,
  );
}

/** Watermark prevents old missing updates from appending newest when bounded windows lack local rows. */
export function computeLatestLocalTurnOrdinal(
  turnItems: ReadonlyArray<{ readonly ordinal: number }>,
): number | null {
  let latest: number | null = null;
  for (const item of turnItems) {
    if (latest === null || item.ordinal > latest) {
      latest = item.ordinal;
    }
  }
  return latest;
}

export function boundedTimelineEncodedBytes(input: {
  readonly visibleTurnItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
}): number {
  let total = 0;
  for (const row of input.visibleTurnItems) {
    total += projectedRowEncodedBytes(row);
  }
  for (const item of input.turnItems) {
    total += bytesOfJson(item);
  }
  return total;
}

export function buildBoundedThreadProjection(input: {
  readonly projection: OrchestrationV2ThreadProjection;
  readonly snapshotSequence: number;
  readonly policy?: ThreadHistoryPagePolicy | undefined;
  readonly pruneOffWindowMessages?: boolean | undefined;
  /** Leads the window when the window has no user turn of its own. */
  readonly detachedPrompt?: DetachedPrompt | undefined;
  /** A prompt the byte budget cuts from the window leads it too; see `cutPrompt`. */
  readonly detachCutPrompt?: boolean | undefined;
}): BoundedProjectionResult {
  const policy = input.policy ?? THREAD_HISTORY_PAGE_POLICY;
  const threadId = input.projection.thread.id;
  const runOrdinals = new Map(input.projection.runs.map((run) => [run.id, run.ordinal]));
  let latestTodoList: (typeof input.projection.plans)[number] | undefined;
  let latestTodoListOrdinal = -1;
  for (const plan of input.projection.plans) {
    const ordinal = plan.runId === null ? undefined : runOrdinals.get(plan.runId);
    if (
      plan.kind === "todo_list" &&
      plan.status !== "superseded" &&
      ordinal !== undefined &&
      ordinal >= latestTodoListOrdinal
    ) {
      latestTodoList = plan;
      latestTodoListOrdinal = ordinal;
    }
  }
  const controlProjection = {
    ...input.projection,
    plans: input.projection.plans.filter(
      (plan) => plan.status === "active" || plan.id === latestTodoList?.id,
    ),
    contextHandoffs: input.projection.contextHandoffs.filter(
      (handoff) => handoff.status === "pending" || handoff.status === "ready",
    ),
  };
  const latestLocalTurnOrdinal = computeLatestLocalTurnOrdinal(input.projection.turnItems);

  const dependencyReserve = (() => {
    let reserve = 0;
    const pendingRequestIds = pendingRequestIdsOf(controlProjection);
    for (const item of controlProjection.turnItems) {
      if (isRetainedDependency(item, pendingRequestIds)) {
        reserve += bytesOfJson(item);
      }
    }
    return reserve;
  })();
  const controlBytes = bytesOfJson({
    ...controlProjection,
    messages: [],
    turnItems: [],
    visibleTurnItems: [],
  });
  // Control state cannot be paged, so the window keeps half the budget; dependency cards take their reserve from that half.
  const windowBudget = Math.max(
    Math.max(policy.maxEncodedBytes / 2 - dependencyReserve, 0),
    policy.maxEncodedBytes - dependencyReserve - controlBytes - 1_024,
  );
  const rowEncodedBytes = (row: OrchestrationV2ProjectedTurnItem) =>
    projectedRowBoundedSnapshotEncodedBytes(row, threadId);
  const selectRecent = (maxEncodedBytes: number) =>
    selectRecentTimelineWindow({
      items: controlProjection.visibleTurnItems,
      snapshotSequence: input.snapshotSequence,
      policy: { ...policy, maxEncodedBytes },
      rowEncodedBytes,
    });
  const stored = input.detachedPrompt;
  const storedRow = stored && detachedPromptRow(stored, threadId);
  // The prompt shares the window's byte budget; it is not an allowance on top of it.
  const first = selectRecent(
    Math.max(windowBudget - (storedRow === undefined ? 0 : rowEncodedBytes(storedRow)), 0),
  );
  const fits = (recent: SelectTimelinePageResult, promptRow: OrchestrationV2ProjectedTurnItem) =>
    recent.items.reduce((total, row) => total + rowEncodedBytes(row), 0) +
      rowEncodedBytes(promptRow) <=
    windowBudget;
  const lead = (recent: SelectTimelinePageResult, prompt: DetachedPrompt) =>
    withDetachedPrompt(recent, prompt, detachedPromptRow(prompt, threadId), input.snapshotSequence);
  const window = ((): DetachedWindow => {
    // The selector always admits the newest row; when that row alone leaves no room, the prompt
    // stays behind the top cursor and the window keeps the whole budget.
    if (stored !== undefined && storedRow !== undefined) {
      return fits(first, storedRow) ? (lead(first, stored) ?? first) : selectRecent(windowBudget);
    }
    // Only a window that starts after a user's message has this set, so other opens stop here.
    const cut =
      input.detachCutPrompt === true && first.hasEarlierUserMessage === true
        ? cutPrompt(controlProjection.visibleTurnItems, first.items.length)
        : undefined;
    if (cut === undefined) return first;
    const cutRow = detachedPromptRow(cut, threadId);
    const shared = fits(first, cutRow)
      ? first
      : selectRecent(Math.max(windowBudget - rowEncodedBytes(cutRow), 0));
    // A prompt that turns out not to lead the window leaves the response as it was.
    return (shared === first || fits(shared, cutRow) ? lead(shared, cut) : undefined) ?? first;
  })();
  const visibleTurnItems = renumberPositions(window.items);
  const windowTurnItems = localTurnItemsForVisibleWindow(controlProjection, visibleTurnItems);
  const dependencyTurnItems = retainedInterruptRequestTurnItems(
    controlProjection,
    visibleTurnItems,
  );
  const turnItemById = new Map<string, OrchestrationV2TurnItem>();
  for (const item of windowTurnItems) {
    turnItemById.set(String(item.id), item);
  }
  for (const item of dependencyTurnItems) {
    turnItemById.set(String(item.id), item);
  }
  const turnItems = [...turnItemById.values()];

  const visiblePlanIds = new Set(
    turnItems.flatMap((item) =>
      item.type === "proposed_plan" || item.type === "todo_list" ? [String(item.planId)] : [],
    ),
  );
  const visibleHandoffIds = new Set(
    turnItems.flatMap((item) => (item.type === "handoff" ? [String(item.contextHandoffId)] : [])),
  );
  const plans = input.projection.plans
    .filter(
      (plan) =>
        plan.status === "active" ||
        plan.id === latestTodoList?.id ||
        visiblePlanIds.has(String(plan.id)),
    )
    .map((plan) =>
      plan.status === "active" || plan.id === latestTodoList?.id
        ? plan
        : plan.kind === "proposed_plan"
          ? { ...plan, markdown: "", detailInTurnItem: true as const }
          : { ...plan, explanation: undefined, detailInTurnItem: true as const },
    );
  const contextHandoffs = input.projection.contextHandoffs
    .filter(
      (handoff) =>
        handoff.status === "pending" ||
        handoff.status === "ready" ||
        visibleHandoffIds.has(String(handoff.id)),
    )
    .map((handoff) =>
      handoff.status === "pending" || handoff.status === "ready"
        ? handoff
        : { ...handoff, summaryText: "", detailInTurnItem: true as const },
    );

  const projection = {
    ...controlProjection,
    plans,
    contextHandoffs,
    messages: messagesForBoundedProjection(
      controlProjection,
      turnItems,
      input.pruneOffWindowMessages === true,
    ),
    turnItems,
    visibleTurnItems,
  };
  return {
    projection,
    historyCursor: window.nextCursor,
    hasMoreHistory: window.hasMoreHistory,
    latestLocalTurnOrdinal,
    ...(window.gapCursor === undefined ? {} : { historyGapCursor: window.gapCursor }),
  };
}

/**
 * The prompt of the turn a window starts inside, when the rows read for the window hold it and
 * the byte budget left it out. `rows` ends with the window's `windowLength` rows. The rules
 * are those of the store's lookup for a turn past the row limit: the nearest turn start
 * decides, and a wake's notification between it and the window starts a later turn.
 */
function cutPrompt(
  rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  windowLength: number,
): DetachedPrompt | undefined {
  const wakeRunIds = new Set<string>();
  for (let index = rows.length - windowLength - 1; index >= 0; index -= 1) {
    const { item, visibility } = rows[index]!;
    if (visibility !== "local") return undefined;
    if (item.type === "notification" && item.runId !== null) wakeRunIds.add(item.runId);
    if (!isThreadHistoryTurnStart(item)) continue;
    wakeRunIds.delete(item.runId ?? "");
    return isThreadHistoryUserTurn(item) &&
      wakeRunIds.size === 0 &&
      bytesOfJson(item) <= THREAD_HISTORY_DETACHED_PROMPT_MAX_BYTES
      ? { item, hasEarlier: index > 0 }
      : undefined;
  }
  return undefined;
}

type DetachedWindow = Pick<SelectTimelinePageResult, "items" | "nextCursor" | "hasMoreHistory"> & {
  readonly gapCursor?: string;
};

function detachedPromptRow(prompt: DetachedPrompt, threadId: ThreadId) {
  return {
    position: 0,
    visibility: "local" as const,
    sourceThreadId: threadId,
    sourceItemId: prompt.item.id,
    item: prompt.item,
  };
}

/**
 * Puts the prompt before a window of rows from later in its turn. The window's cursor then
 * loads the rows between them, and the top cursor starts at the prompt.
 */
function withDetachedPrompt(
  window: SelectTimelinePageResult,
  prompt: DetachedPrompt,
  promptRow: ReturnType<typeof detachedPromptRow>,
  snapshotSequence: number,
): DetachedWindow | undefined {
  const oldest = window.items[0];
  // The store checks turn starts against its wider window; this window can start later, on
  // another run's opening notification, so the prompt must share the window's first run.
  const windowRunId = window.items.find((row) => row.item.runId !== null)?.item.runId;
  if (
    oldest === undefined ||
    oldest.visibility !== "local" ||
    prompt.item.ordinal >= oldest.item.ordinal ||
    windowRunId !== prompt.item.runId ||
    window.items.some((row) => isThreadHistoryUserTurn(row.item))
  ) {
    return undefined;
  }
  const cursorAt = (sourceItemId: string, ordinal: number) =>
    encodeThreadHistoryCursor({
      snapshotSequence,
      sourceThreadId: promptRow.sourceThreadId,
      sourceItemId,
      position: 0,
      ordinal,
    });
  return {
    items: [promptRow, ...window.items],
    nextCursor: prompt.hasEarlier ? cursorAt(prompt.item.id, prompt.item.ordinal) : null,
    hasMoreHistory: prompt.hasEarlier,
    gapCursor: window.nextCursor ?? cursorAt(oldest.sourceItemId, oldest.item.ordinal),
  };
}
