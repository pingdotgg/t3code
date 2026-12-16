import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import {
  CommandId,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
  type RunAttemptId,
} from "./baseSchemas.ts";
import type {
  OrchestrationV2Actor,
  OrchestrationV2AppThread,
  OrchestrationV2AppThreadLineage,
  OrchestrationV2Checkpoint,
  OrchestrationV2CreationSource,
  OrchestrationV2ExecutionNode,
  OrchestrationV2IdleCompaction,
  OrchestrationV2LinkOrigin,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadVisit,
} from "./orchestrationV2.ts";

/**
 * Work from a link paired below full access may change only work from the same link; a
 * full-access link's agents already run as this environment's user. An origin without a
 * recorded access stays fenced, and a moved thread its user here adopted is not.
 */
export const linkOriginIsFenced = (origin: OrchestrationV2LinkOrigin) =>
  origin.access !== "full-access" && origin.adopted !== true;

/** Whether a thread arrived here through a move from a linked environment. */
export const isMovedThreadId = (threadId: string) => threadId.startsWith("thread:import:");

/**
 * Subagents and side chats live inside their parent's view, and a workflow run's agent steps
 * inside the run's, never in thread lists.
 */
export const isListedThreadLineage = (lineage: OrchestrationV2AppThreadLineage): boolean =>
  lineage.relationshipToParent !== "subagent" &&
  lineage.sideChat !== true &&
  lineage.workflowStep !== true;

export function applyOrchestrationV2ThreadVisit<Thread extends OrchestrationV2AppThread>(
  thread: Thread,
  visit: OrchestrationV2ThreadVisit,
): Thread {
  return {
    ...thread,
    lastVisitedAt: visit.lastVisitedAt,
    ...(visit.opens === undefined ? {} : { opens: visit.opens }),
  };
}

/** A thread another agent drives: a local subagent or a task delegated from a linked environment. */
export const isDelegatedAppThread = (
  thread: Pick<OrchestrationV2AppThread, "lineage" | "delegatedFrom">,
): boolean =>
  // MCP-launched threads store `delegatedFrom: null` at runtime, so check both absent shapes.
  thread.lineage.relationshipToParent === "subagent" || thread.delegatedFrom != null;

/** Provider-native children cannot receive messages; T3 delegate_task children can. */
export function isProviderNativeSubagentThread(thread: {
  readonly lineage: Pick<OrchestrationV2AppThreadLineage, "relationshipToParent">;
  readonly creationSource: OrchestrationV2AppThread["creationSource"];
}): boolean {
  return thread.lineage.relationshipToParent === "subagent" && thread.creationSource === "provider";
}

export const IDLE_COMPACTION_TEXT = "/compact";

/**
 * Clients send Stop without a reason; server callers acting for an agent always set one, so a
 * missing reason means a person stopped the run. Clients show these defaults translated.
 */
export const RUN_STOPPED_BY_USER_REASON = "Stopped by user";
export const RUN_STOPPED_BY_PROVIDER_REASON = "Stopped by the provider";

export interface CompactionMessageFields {
  readonly role: string;
  readonly text: string;
  readonly attachments?: ReadonlyArray<unknown> | undefined;
  readonly createdBy?: OrchestrationV2Actor | undefined;
  readonly creationSource?: OrchestrationV2CreationSource | undefined;
  readonly idleCompaction?: OrchestrationV2IdleCompaction | undefined;
}

/** A prompt that only asks the provider to compact, so its turn is the compaction itself. */
export function isCompactionCommandMessage(message: CompactionMessageFields): boolean {
  return (
    message.role === "user" &&
    message.text.trim().toLowerCase() === IDLE_COMPACTION_TEXT &&
    (message.attachments?.length ?? 0) === 0
  );
}

export function orchestrationV2RunWorkStartedAt(
  run: Pick<OrchestrationV2Run, "workStartedAt" | "startedAt" | "requestedAt">,
): OrchestrationV2Run["requestedAt"] {
  return run.workStartedAt ?? run.startedAt ?? run.requestedAt;
}

/** The status to show for a subagent: a parked child reads as waiting, not as finished. */
export function orchestrationV2SubagentDisplayStatus(
  subagent: Pick<OrchestrationV2Subagent, "status" | "parked">,
): OrchestrationV2Subagent["status"] {
  return subagent.status === "idle" && subagent.parked === true ? "waiting" : subagent.status;
}

export function isOrchestrationV2WorkActive(
  status: OrchestrationV2ExecutionNode["status"],
): boolean {
  return status === "pending" || status === "running" || status === "waiting";
}

export function isDeliveredProviderTurn(
  turn: Pick<OrchestrationV2ProviderTurn, "promptDropped">,
): boolean {
  return turn.promptDropped !== true;
}

/** Codex goals can span multiple native turns within one attempt. */
export function latestProviderTurnForAttempt<
  Turn extends Pick<OrchestrationV2ProviderTurn, "runAttemptId" | "ordinal">,
>(
  providerTurns: ReadonlyArray<Turn>,
  attemptId: RunAttemptId | null | undefined,
): Turn | undefined {
  let latest: Turn | undefined;
  for (const turn of providerTurns) {
    if (attemptId == null || turn.runAttemptId !== attemptId) continue;
    if (latest === undefined || turn.ordinal > latest.ordinal) latest = turn;
  }
  return latest;
}

/** A queued provider thread reserves a seat for the next run; it does not own the thread yet. */
export function isQueuedProviderThreadPlaceholder(
  providerThread: Pick<
    OrchestrationV2ProviderThread,
    "status" | "firstRunOrdinal" | "nativeThreadRef" | "providerSessionId"
  >,
): boolean {
  return (
    providerThread.status === "not_loaded" &&
    providerThread.firstRunOrdinal === null &&
    providerThread.nativeThreadRef === null &&
    providerThread.providerSessionId === null
  );
}

export const OrchestrationV2CheckpointFileSummary = Schema.Struct({
  // Exact, as git reports it: file names may start or end with whitespace.
  path: Schema.NonEmptyString,
  kind: TrimmedNonEmptyString,
  additions: NonNegativeInt,
  deletions: NonNegativeInt,
});
export type OrchestrationV2CheckpointFileSummary = typeof OrchestrationV2CheckpointFileSummary.Type;

/**
 * The checkpoint a file rewind to run `targetOrdinal` restores a tracked repository to, given that
 * repository scope's checkpoints. Its records are sparse: the first snapshot at or after the
 * target is the target's own, or the baseline taken before the first later run that changed the
 * repository. Null when no later run changed it, or when that state was never snapshotted.
 */
export function repositoryRewindCheckpoint<
  Checkpoint extends Pick<OrchestrationV2Checkpoint, "ordinalWithinScope" | "runId" | "status">,
>(checkpoints: ReadonlyArray<Checkpoint>, targetOrdinal: number): Checkpoint | null {
  let first: Checkpoint | undefined;
  for (const checkpoint of checkpoints) {
    if (checkpoint.status !== "ready" || checkpoint.ordinalWithinScope < targetOrdinal) continue;
    if (first === undefined || checkpoint.ordinalWithinScope < first.ordinalWithinScope)
      first = checkpoint;
  }
  if (first === undefined) return null;
  // A later run's own checkpoint holds that run's changes, not the state before them.
  if (first.ordinalWithinScope !== targetOrdinal && first.runId !== null) return null;
  // A run whose snapshot failed in between may have changed the repository unrecorded.
  const end = first.ordinalWithinScope;
  const unrecorded = checkpoints.some(
    (checkpoint) =>
      checkpoint.runId !== null &&
      (checkpoint.status === "error" || checkpoint.status === "missing") &&
      checkpoint.ordinalWithinScope > targetOrdinal &&
      checkpoint.ordinalWithinScope < end,
  );
  return unrecorded ? null : first;
}

export class OrchestrationV2CheckpointUnavailableError extends Schema.TaggedError<OrchestrationV2CheckpointUnavailableError>()(
  "OrchestrationV2CheckpointUnavailableError",
  {
    threadId: ThreadId,
    target: Schema.String,
  },
) {
  override get message(): string {
    return `Rollback target ${this.target} is unavailable for thread ${this.threadId}.`;
  }
}

/**
 * A settled top-level thread settled before `beforeMs`. Shells that omit older settled threads
 * count every such thread, so the server and clients share this one rule. A task delegated from a
 * linked environment never is: only the client knows whether it lists it under its parent.
 */
export function isOlderSettledThreadShell(
  thread: Pick<
    OrchestrationV2ThreadShell,
    "lineage" | "delegatedFrom" | "settledOverride" | "settledAt"
  >,
  beforeMs: number,
): boolean {
  return (
    isListedThreadLineage(thread.lineage) &&
    thread.delegatedFrom == null &&
    thread.settledOverride === "settled" &&
    thread.settledAt !== null &&
    DateTime.toEpochMillis(thread.settledAt) < beforeMs
  );
}

export const ORCHESTRATION_V2_WS_METHODS = {
  dispatchCommand: "orchestration.dispatchCommand",
  getTurnDiff: "orchestration.getTurnDiff",
  getFullThreadDiff: "orchestration.getFullThreadDiff",
  searchThreads: "orchestration.searchThreads",
  searchThread: "orchestration.searchThread",
  searchThreadStream: "orchestration.searchThreadStream",
  getArchivedShellSnapshot: "orchestration.getArchivedShellSnapshot",
  getThreadFamily: "orchestration.getThreadFamily",
  getThreadTitles: "orchestration.getThreadTitles",
  getThreadLinkMetadata: "orchestration.getThreadLinkMetadata",
  getWorktreeThreadIds: "orchestration.getWorktreeThreadIds",
  getOlderSettledThreads: "orchestration.getOlderSettledThreads",
  getThreadProjection: "orchestration.getThreadProjection",
  getWorkflowScript: "orchestration.getWorkflowScript",
  getNativeChildWork: "orchestration.getNativeChildWork",
  stopWorkflow: "orchestration.stopWorkflow",
  forceStopThread: "orchestration.forceStopThread",
  getTurnItem: "orchestration.getTurnItem",
  launchThread: "orchestration.launchThread",
  subscribeShell: "orchestration.subscribeShell",
  subscribeThread: "orchestration.subscribeThread",
  subscribeCommandOutput: "orchestration.subscribeCommandOutput",
  subscribePromptSuggestion: "orchestration.subscribePromptSuggestion",
} as const;

export class OrchestrationV2ThreadLaunchError extends Schema.TaggedError<OrchestrationV2ThreadLaunchError>()(
  "OrchestrationV2ThreadLaunchError",
  {
    commandId: CommandId,
    projectId: ProjectId,
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
    // Nothing was created: the requested thread id belongs to another thread, so retry with a new one.
    threadIdTaken: Schema.optional(Schema.Literal(true)),
  },
) {}
