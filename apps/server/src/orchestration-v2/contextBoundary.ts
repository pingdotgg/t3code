import {
  isBotThreadId,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type ScheduledTaskId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";
import { cancelledBeforeStart } from "./RestartBackgroundNote.ts";

type Prompt = Extract<OrchestrationV2TurnItem, { type: "user_message" }>;
type PromptIndex = { byRun: Map<string, Prompt>; byMessage: Map<string, Prompt> };

// Projection turnItems arrays are replaced rather than mutated in place, so each list is indexed once.
const promptIndexes = new WeakMap<ReadonlyArray<OrchestrationV2TurnItem>, PromptIndex>();

/** A fresh-session schedule run starts a side conversation; the thread's own one continues past it. */
export function isScheduledFreshRun(
  run: Pick<OrchestrationV2Run, "id" | "freshContext" | "userMessageId">,
  turnItems: OrchestrationV2ThreadProjection["turnItems"],
): boolean {
  return run.freshContext === true && scheduledRunTaskId(run, turnItems) !== undefined;
}

/** The schedule that sent the run's prompt, when one did. */
export function scheduledRunTaskId(
  run: Pick<OrchestrationV2Run, "id" | "userMessageId">,
  turnItems: OrchestrationV2ThreadProjection["turnItems"],
): ScheduledTaskId | undefined {
  // A steering restart replaces userMessageId; the run's first prompt still records its origin.
  // A command read loads these prompts for every fresh-context run and the thread's first run.
  if (turnItems.length === 0) return undefined;
  let index = promptIndexes.get(turnItems);
  if (index === undefined) {
    index = { byRun: new Map(), byMessage: new Map() };
    for (const item of turnItems) {
      if (item.type !== "user_message") continue;
      // A notification can start the run, leaving a steer as its first user message.
      if (item.inputIntent !== "turn_start" && item.inputIntent !== "queued_turn") continue;
      if (item.runId !== null) {
        const first = index.byRun.get(item.runId);
        if (first === undefined || item.ordinal < first.ordinal) index.byRun.set(item.runId, item);
      }
      if (!index.byMessage.has(item.messageId)) index.byMessage.set(item.messageId, item);
    }
    promptIndexes.set(turnItems, index);
  }
  return (index.byRun.get(run.id) ?? index.byMessage.get(run.userMessageId))?.scheduledTaskId;
}

/** Ordinal of the latest started, not rolled back, fresh-context run. Runs before it never reach a provider again. */
export function contextBoundaryOrdinal(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "turnItems">,
): number {
  let boundary = 0;
  for (const run of projection.runs) {
    if (
      run.freshContext === true &&
      run.status !== "queued" &&
      run.status !== "rolled_back" &&
      !cancelledBeforeStart(run) &&
      run.ordinal > boundary &&
      !isScheduledFreshRun(run, projection.turnItems)
    ) {
      boundary = run.ordinal;
    }
  }
  return boundary;
}

export interface CompactedBotSession {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly compactions: ReadonlyArray<Extract<OrchestrationV2TurnItem, { type: "compaction" }>>;
}

/**
 * The bot thread's session before `ordinal` when its provider compacted it: the started runs from
 * the context boundary before `ordinal`, and their completed compactions. A schedule's fresh run and
 * the wakes on its provider thread are a side conversation, and a rolled-back run left the session.
 */
export const compactedBotSession = Effect.fn("contextBoundary.compactedBotSession")(function* (
  projectionStore: Pick<ProjectionStoreV2Shape, "getThreadRecords">,
  threadId: ThreadId,
  ordinal: number,
) {
  if (!isBotThreadId(threadId)) return undefined;
  // Command reads leave out runs or prompts the boundary depends on.
  const earlier = (yield* projectionStore.getThreadRecords(threadId, ["runs"])).runs.filter(
    (run) => run.ordinal < ordinal,
  );
  const freshRunIds = earlier.filter((run) => run.freshContext === true).map((run) => run.id);
  const prompts =
    freshRunIds.length === 0
      ? []
      : (yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
          turnItemTypes: ["user_message"],
          turnItemRunIds: freshRunIds,
        })).turnItems;
  const boundary = contextBoundaryOrdinal({ runs: earlier, turnItems: prompts });
  const sideProviderThreadIds = new Set(
    earlier.flatMap((run) =>
      run.providerThreadId !== null && isScheduledFreshRun(run, prompts)
        ? [run.providerThreadId]
        : [],
    ),
  );
  const runs = earlier.filter(
    (run) =>
      run.ordinal >= boundary &&
      run.startedAt !== null &&
      run.status !== "rolled_back" &&
      (run.providerThreadId === null || !sideProviderThreadIds.has(run.providerThreadId)),
  );
  if (runs.length === 0) return undefined;
  const { turnItems } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
    turnItemTypes: ["compaction"],
    turnItemStatuses: ["completed"],
    turnItemRunIds: runs.map((run) => run.id),
  });
  const compactions = turnItems.filter(
    (item): item is Extract<OrchestrationV2TurnItem, { type: "compaction" }> =>
      item.type === "compaction",
  );
  return compactions.length === 0
    ? undefined
    : ({ runs, compactions } satisfies CompactedBotSession);
});

/** Rows of runs from the latest context boundary on; all rows when nothing was cleared. */
export function turnItemsSinceContextBoundary(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "turnItems">,
): { readonly boundary: number; readonly turnItems: OrchestrationV2ThreadProjection["turnItems"] } {
  const boundary = contextBoundaryOrdinal(projection);
  if (boundary === 0) return { boundary, turnItems: projection.turnItems };
  const kept = new Set(
    projection.runs.filter((run) => run.ordinal >= boundary).map((run) => run.id),
  );
  return {
    boundary,
    turnItems: projection.turnItems.filter((item) => item.runId !== null && kept.has(item.runId)),
  };
}

/**
 * Root provider threads another one has compacted past: resuming one would bring back the
 * history that compaction dropped, so a switch back starts a new session from a handoff instead.
 */
export function providerThreadsRetiredByCompaction(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "providerThreads" | "runs" | "turnItems"
  >,
  completedCompactions: ReadonlyArray<OrchestrationV2TurnItem>,
): ReadonlySet<OrchestrationV2ProviderThread["id"]> {
  const roots = projection.providerThreads.filter(
    (providerThread) =>
      providerThread.appThreadId === projection.thread.id && providerThread.ownerNodeId === null,
  );
  const rootIds = new Set(roots.map((providerThread) => providerThread.id));
  // A fresh-session schedule run compacts its own side conversation, not the thread's.
  const ordinalOf = new Map(
    projection.runs.flatMap((run) =>
      run.status === "rolled_back" || isScheduledFreshRun(run, projection.turnItems)
        ? []
        : [[run.id, run.ordinal] as const],
    ),
  );
  const compactedAt = new Map<OrchestrationV2ProviderThread["id"], number>();
  for (const item of completedCompactions) {
    if (item.type !== "compaction" || item.status !== "completed") continue;
    if (item.providerThreadId === null || !rootIds.has(item.providerThreadId)) continue;
    const ordinal = item.runId === null ? undefined : ordinalOf.get(item.runId);
    if (ordinal === undefined) continue;
    compactedAt.set(
      item.providerThreadId,
      Math.max(ordinal, compactedAt.get(item.providerThreadId) ?? 0),
    );
  }
  const retired = new Set<OrchestrationV2ProviderThread["id"]>();
  for (const providerThread of roots) {
    // Imported, forked, and turn-0-rewound roots hold native history; pending reservations do not.
    const lastRunOrdinal =
      providerThread.lastRunOrdinal ?? (providerThread.nativeThreadRef === null ? null : 0);
    if (lastRunOrdinal === null) continue;
    for (const [compactedId, ordinal] of compactedAt) {
      if (compactedId !== providerThread.id && ordinal > lastRunOrdinal) {
        retired.add(providerThread.id);
        break;
      }
    }
  }
  return retired;
}
