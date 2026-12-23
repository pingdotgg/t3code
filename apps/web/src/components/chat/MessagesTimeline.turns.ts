import { createSubagentWakeMatcher } from "@t3tools/client-runtime/state/subagentRuntime";
import { RunId } from "@t3tools/contracts";
import { timelineEntryIsPersistentResourceCard, type TimelineEntry } from "../../session-logic";

type MessageEntry = Extract<TimelineEntry, { kind: "message" }>;

export interface TimelineTurnContinuation {
  readonly kind: "steer" | "notification";
  readonly entry: TimelineEntry;
  readonly startIndex: number;
}

export interface TimelineTurn {
  readonly id: RunId;
  readonly runId: RunId | null;
  readonly prompt: TimelineEntry | null;
  readonly continuations: ReadonlyArray<TimelineTurnContinuation>;
  readonly entries: ReadonlyArray<TimelineEntry>;
  readonly reply: MessageEntry | null;
  readonly streaming: boolean;
  readonly startedAt: string;
  readonly anchorEntryId: string;
}

export interface TimelineTurns {
  readonly turns: ReadonlyArray<TimelineTurn>;
  readonly latestBoundaryIndex: number;
  readonly liveRunlessTurnId: RunId | null;
  readonly terminalAssistantMessageIds: ReadonlySet<string>;
  readonly steerReplyIds: ReadonlySet<string>;
}

export interface DeriveTurnsOptions {
  readonly turnWorkFold: boolean;
  readonly separateWakeRunIds?: ReadonlySet<RunId>;
}

export function timelineEntryIsSteer(entry: TimelineEntry): boolean {
  return (
    entry.kind === "message" &&
    entry.message.role === "user" &&
    (entry.message.inputIntent === "steer" ||
      entry.message.inputIntent === "promoted_queued_to_steer")
  );
}

export function timelineEntryStartsResponse(entry: TimelineEntry): boolean {
  return (
    (entry.kind === "message" && entry.message.role === "user" && !timelineEntryIsSteer(entry)) ||
    (entry.kind === "work" && entry.entry.itemType === "notification")
  );
}

export function responseBoundaryRunId(entry: TimelineEntry): RunId | null {
  if (entry.kind === "message") return entry.message.runId ?? null;
  if (entry.kind === "work") return entry.entry.runId ?? null;
  return null;
}

export function runlessTurnFoldRunId(promptEntryId: string): RunId {
  return RunId.make(`runless:${promptEntryId}`);
}

export function isActionableSystemNotice(entry: TimelineEntry): boolean {
  if (entry.kind !== "work" || entry.entry.itemType !== "system_notice") return false;
  const item = entry.entry.projectedItem?.item ?? entry.entry.structuredPayload;
  return item?.type === "system_notice" && item.mcpSignIn !== undefined;
}

export function timelineEntryTurnId(entry: TimelineEntry, runlessKey: RunId | null): RunId | null {
  if (isActionableSystemNotice(entry)) return null;
  if (entry.kind === "message" && entry.message.role === "assistant") {
    return entry.message.runId ?? runlessKey;
  }
  if (entry.kind === "work") {
    return entry.entry.runId ?? runlessKey;
  }
  if (
    entry.kind === "event" &&
    (timelineEntryIsPersistentResourceCard(entry) ||
      entry.projectedItem.item.type === "subagent" ||
      // The stopped fold says so itself and drops the divider.
      entry.projectedItem.item.type === "run_interrupt_result")
  ) {
    return entry.projectedItem.item.runId ?? runlessKey;
  }
  return null;
}

export function deriveTerminalAssistantMessageIds(
  timelineEntries: ReadonlyArray<TimelineEntry>,
): ReadonlySet<string> {
  const lastAssistantMessageIdByResponseKey = new Map<string, string>();
  let nullTurnResponseIndex = 0;
  for (const timelineEntry of timelineEntries) {
    if (timelineEntry.kind !== "message") continue;
    const { message } = timelineEntry;
    if (message.role === "user") {
      nullTurnResponseIndex += 1;
      continue;
    }
    if (
      message.role !== "assistant" ||
      (timelineEntry.projectedItem?.item.type === "assistant_message" &&
        timelineEntry.projectedItem.item.delivery === "async")
    ) {
      continue;
    }
    const responseKey = message.runId
      ? `turn:${message.runId}`
      : `unkeyed:${nullTurnResponseIndex}`;
    lastAssistantMessageIdByResponseKey.set(responseKey, message.id);
  }
  return new Set(lastAssistantMessageIdByResponseKey.values());
}

// Commentary and partial output before a steer stay folded; only replies stay visible.
function steerReplyPhase(entry: MessageEntry): boolean {
  const item = entry.projectedItem?.item;
  return (
    item?.type !== "assistant_message" || item.phase === undefined || item.phase === "final_answer"
  );
}

interface MutableTurn {
  id: RunId;
  runId: RunId | null;
  prompt: TimelineEntry | null;
  continuations: TimelineTurnContinuation[];
  entries: TimelineEntry[];
  reply: MessageEntry | null;
  streaming: boolean;
  startedAt: string;
  anchorEntryId: string;
}

export function deriveTurns(
  entries: ReadonlyArray<TimelineEntry>,
  options: DeriveTurnsOptions,
): TimelineTurns {
  const { turnWorkFold } = options;
  const terminalAssistantMessageIds = deriveTerminalAssistantMessageIds(entries);

  const opensTurn: boolean[] = [];
  const midTurnNotification: boolean[] = [];
  const promptIndexByRunId = new Map<RunId, number>();
  const seenRunIds = new Set<RunId>();
  for (const [index, entry] of entries.entries()) {
    const runId = responseBoundaryRunId(entry);
    const midTurn =
      entry.kind === "work" &&
      entry.entry.itemType === "notification" &&
      runId !== null &&
      seenRunIds.has(runId);
    if (runId !== null) seenRunIds.add(runId);
    const opens = timelineEntryStartsResponse(entry) && !(turnWorkFold && midTurn);
    opensTurn.push(opens);
    midTurnNotification.push(midTurn);
    if (opens && runId !== null && !promptIndexByRunId.has(runId)) {
      promptIndexByRunId.set(runId, index);
    }
  }

  const turnsById = new Map<RunId, MutableTurn>();
  const steerReplyIds = new Set<string>();
  let latestBoundaryIndex = -1;
  let runlessKey: RunId | null = null;
  let responseKey: RunId | null = null;
  let pendingBoundary: { createdAt: string; anchorEntryId: string } | null = null;
  let lastReplyId: string | null = null;
  const wakeTargetByRunId = new Map<RunId, RunId>();
  const wakes = createSubagentWakeMatcher();
  let previousKey: RunId | null = null;

  for (const [index, entry] of entries.entries()) {
    const entryRunId = responseBoundaryRunId(entry);
    const wake =
      entry.kind === "work" && entry.entry.itemType === "notification" ? entry.entry : null;
    if (
      previousKey !== null &&
      wake?.runId != null &&
      wake.runId !== previousKey &&
      !options.separateWakeRunIds?.has(wake.runId) &&
      wakes.matches(wake.projectedItem?.item, previousKey)
    ) {
      wakeTargetByRunId.set(wake.runId, previousKey);
    } else if (opensTurn[index]) {
      const next = entries[index + 1];
      pendingBoundary = next ? { createdAt: entry.createdAt, anchorEntryId: next.id } : null;
      runlessKey = entryRunId === null ? runlessTurnFoldRunId(entry.id) : null;
      responseKey = entryRunId ?? runlessKey;
      previousKey = responseKey;
      latestBoundaryIndex = index;
      if (!midTurnNotification[index]) lastReplyId = null;
      continue;
    }

    const continuation = timelineEntryIsSteer(entry)
      ? "steer"
      : midTurnNotification[index]
        ? "notification"
        : null;
    if (continuation !== null) {
      if (continuation === "steer" && entryRunId !== null) {
        if (lastReplyId !== null) steerReplyIds.add(lastReplyId);
        lastReplyId = null;
      }
      const ownId = entryRunId ?? responseKey;
      const turnId = ownId === null ? null : (wakeTargetByRunId.get(ownId) ?? ownId);
      const turn = turnId === null ? undefined : turnsById.get(turnId);
      if (turn) {
        turn.continuations.push({ kind: continuation, entry, startIndex: turn.entries.length });
      }
      const next = entries[index + 1];
      if (turnWorkFold && next) {
        if (turn) turn.anchorEntryId = next.id;
        else if (pendingBoundary !== null) pendingBoundary.anchorEntryId = next.id;
      }
      continue;
    }

    if (
      entry.kind === "message" &&
      entry.message.role === "assistant" &&
      entry.attempt?.status !== "superseded" &&
      steerReplyPhase(entry)
    ) {
      lastReplyId = entry.id;
    }

    const ownTurnId = timelineEntryTurnId(entry, runlessKey);
    if (ownTurnId === null) continue;
    // Resumed subagents keep their position and fold with their original turn.
    const resolvedId =
      responseKey !== null && (promptIndexByRunId.get(ownTurnId) ?? -1) > index
        ? responseKey
        : ownTurnId;
    const turnId = wakeTargetByRunId.get(resolvedId) ?? resolvedId;
    if (entry.kind === "event") wakes.record(entry.projectedItem.item, turnId);
    previousKey = turnId;
    let turn = turnsById.get(turnId);
    if (!turn) {
      const runId = turnId === runlessKey ? null : turnId;
      const promptIndex = runId === null ? latestBoundaryIndex : promptIndexByRunId.get(runId);
      const prompt = promptIndex === undefined ? null : (entries[promptIndex] ?? null);
      turn = {
        id: turnId,
        runId,
        prompt,
        continuations: [],
        entries: [],
        reply: null,
        streaming: false,
        startedAt: pendingBoundary?.createdAt ?? entry.createdAt,
        anchorEntryId: pendingBoundary?.anchorEntryId ?? entry.id,
      };
      pendingBoundary = null;
      turnsById.set(turnId, turn);
    }
    turn.entries.push(entry);
    if (entry.kind === "message") {
      if (terminalAssistantMessageIds.has(entry.message.id)) turn.reply = entry;
      if (entry.message.streaming) turn.streaming = true;
    }
  }

  return {
    turns: [...turnsById.values()],
    latestBoundaryIndex,
    liveRunlessTurnId: runlessKey,
    terminalAssistantMessageIds,
    steerReplyIds,
  };
}
