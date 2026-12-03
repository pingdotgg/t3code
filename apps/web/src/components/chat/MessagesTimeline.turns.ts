import { RunId } from "@t3tools/contracts";
import { timelineEntryIsPersistentResourceCard, type TimelineEntry } from "../../session-logic";

type MessageEntry = Extract<TimelineEntry, { kind: "message" }>;

/** What opened a turn: a prompt, a steer read as a run's first input, or a wake-up notification. */
export type TimelineTurnTrigger = "user" | "steer" | "notification";

/** A steer or mid-turn notification that continues a running turn instead of opening one. */
export interface TimelineTurnContinuation {
  readonly kind: "steer" | "notification";
  readonly entry: TimelineEntry;
  /** Index into the turn's `entries` where the work after this input starts. */
  readonly startIndex: number;
}

export interface TimelineTurn {
  /** The run id, or a `runless:<promptId>` key for a prompt without a run. */
  readonly id: RunId;
  readonly runId: RunId | null;
  readonly trigger: TimelineTurnTrigger;
  /** The input that opened this turn's run, when the timeline holds it. */
  readonly prompt: TimelineEntry | null;
  readonly continuations: ReadonlyArray<TimelineTurnContinuation>;
  /** The response in timeline order: work, replies, subagent and resource cards, interrupts. */
  readonly entries: ReadonlyArray<TimelineEntry>;
  /** The run's last assistant message. */
  readonly reply: MessageEntry | null;
  readonly streaming: boolean;
  /** The opening input's time; entry times omit startup. */
  readonly startedAt: string;
  /** The entry the turn's fold row sits above. */
  readonly anchorEntryId: string;
}

export interface TimelineTurns {
  /** In the order each turn's first response entry appears. */
  readonly turns: ReadonlyArray<TimelineTurn>;
  /** The entry that opened the latest turn, or -1. */
  readonly latestBoundaryIndex: number;
  /** The latest turn's key when its prompt had no run. */
  readonly liveRunlessTurnId: RunId | null;
  readonly terminalAssistantMessageIds: ReadonlySet<string>;
  /** Replies sent before a steer was read; they stay visible above it. */
  readonly steerReplyIds: ReadonlySet<string>;
}

export interface DeriveTurnsOptions {
  /**
   * The redesign: a notification for a run already under way continues it, and the fold
   * sits below the latest steer. Off keeps main: every notification opens a turn and each
   * steer splits the work after it into its own segment.
   */
  readonly turnWorkFold: boolean;
  /** With `turnWorkFold`, these runs' system notices join the turn its fold names. */
  readonly failedRunIds?: ReadonlySet<RunId>;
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

/** The turn an entry folds into; prompts, steers, plans and notices belong to none. */
export function timelineEntryTurnId(entry: TimelineEntry, runlessKey: RunId | null): RunId | null {
  if (entry.kind === "work" && entry.entry.itemType === "system_notice") return null;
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
    if (message.role !== "assistant") continue;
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

function triggerOf(entry: TimelineEntry): TimelineTurnTrigger {
  if (entry.kind === "work") return "notification";
  return timelineEntryIsSteer(entry) ? "steer" : "user";
}

interface MutableTurn {
  id: RunId;
  runId: RunId | null;
  trigger: TimelineTurnTrigger;
  prompt: TimelineEntry | null;
  continuations: TimelineTurnContinuation[];
  entries: TimelineEntry[];
  reply: MessageEntry | null;
  streaming: boolean;
  startedAt: string;
  anchorEntryId: string;
}

/**
 * Groups the timeline into turns in two linear passes. A turn is keyed by its run (or its
 * runless prompt), so a run's late entries rejoin it wherever they land.
 */
export function deriveTurns(
  entries: ReadonlyArray<TimelineEntry>,
  options: DeriveTurnsOptions,
): TimelineTurns {
  const { turnWorkFold } = options;
  const terminalAssistantMessageIds = deriveTerminalAssistantMessageIds(entries);

  // A notification opens a turn only as its run's first input; later ones are mid-turn.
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
  const steerOpenedRunIds = new Set<RunId>();
  const steerReplyIds = new Set<string>();
  let latestBoundaryIndex = -1;
  // Key runless responses per prompt so a later V2 run never unfolds imported turns.
  let runlessKey: RunId | null = null;
  let responseKey: RunId | null = null;
  let pendingBoundary: { createdAt: string; anchorEntryId: string } | null = null;
  let lastReplyId: string | null = null;

  for (const [index, entry] of entries.entries()) {
    const entryRunId = responseBoundaryRunId(entry);
    if (opensTurn[index]) {
      const next = entries[index + 1];
      pendingBoundary = next ? { createdAt: entry.createdAt, anchorEntryId: next.id } : null;
      runlessKey = entryRunId === null ? runlessTurnFoldRunId(entry.id) : null;
      responseKey = entryRunId ?? runlessKey;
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
      const turnId = entryRunId ?? responseKey;
      const turn = turnId === null ? undefined : turnsById.get(turnId);
      if (turn) {
        turn.continuations.push({ kind: continuation, entry, startIndex: turn.entries.length });
      } else if (continuation === "steer" && entryRunId !== null) {
        steerOpenedRunIds.add(entryRunId);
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

    const ownTurnId =
      timelineEntryTurnId(entry, runlessKey) ??
      (turnWorkFold &&
      entry.kind === "work" &&
      entry.entry.itemType === "system_notice" &&
      entry.entry.runId &&
      options.failedRunIds?.has(entry.entry.runId)
        ? entry.entry.runId
        : null);
    if (ownTurnId === null) continue;
    // Resumed subagents keep their position and fold with their original turn.
    const turnId =
      responseKey !== null && (promptIndexByRunId.get(ownTurnId) ?? -1) > index
        ? responseKey
        : ownTurnId;
    let turn = turnsById.get(turnId);
    if (!turn) {
      const runId = turnId === runlessKey ? null : turnId;
      const promptIndex = runId === null ? latestBoundaryIndex : promptIndexByRunId.get(runId);
      const prompt = promptIndex === undefined ? null : (entries[promptIndex] ?? null);
      const opener = entries[latestBoundaryIndex];
      turn = {
        id: turnId,
        runId,
        trigger: prompt
          ? triggerOf(prompt)
          : runId !== null && steerOpenedRunIds.has(runId)
            ? "steer"
            : opener
              ? triggerOf(opener)
              : "user",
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
