import type {
  MessageId,
  NodeId,
  OrchestrationV2ContextTransfer,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type {
  ProjectionRecords,
  ProjectionStoreV2Error,
  ProjectionStoreV2Shape,
} from "../orchestration-v2/ProjectionStore.ts";

export interface UsageWindow {
  readonly startMs: number;
  readonly endMs: number | null;
}

type SentMessage = {
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly createdAt: DateTime.Utc;
  readonly runId: RunId | null;
};

export type UsageSessions = ReadonlyMap<string, ReadonlyArray<UsageWindow>>;

export interface ThreadUsageScopeReader {
  readonly getThreadRecords: ProjectionStoreV2Shape["getThreadRecords"];
  readonly listMessagesSentBy: (
    senderThreadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<SentMessage>, ProjectionStoreV2Error>;
}

export interface ThreadUsageScope {
  readonly sessions: UsageSessions;
  readonly threads: number;
  readonly remoteTasks: number;
  readonly inferredTasks: number;
  readonly activeThreadIds: ReadonlyArray<ThreadId>;
  readonly instancesByThread: ReadonlyMap<ThreadId, ReadonlySet<ProviderInstanceId>>;
  readonly settledAtMs: number | null;
  readonly activityMs: number;
}

const THREAD_USAGE_FIELDS = ["runs", "attempts", "providerThreads", "subagents"] as const;
type ThreadUsageRecords = ProjectionRecords<(typeof THREAD_USAGE_FIELDS)[number]>;
type RunStart = { readonly runId: RunId; readonly ordinal: number; readonly startMs: number };
type ScopeEntry = { all: boolean; readonly runIds: Set<RunId> };
type PendingScope = {
  readonly threadId: ThreadId;
  readonly all: boolean;
  readonly runIds: ReadonlyArray<RunId>;
};

const compareRunStarts = (left: RunStart, right: RunStart) =>
  left.startMs - right.startMs || left.ordinal - right.ordinal;

const mergeWindows = (windows: ReadonlyArray<UsageWindow>): ReadonlyArray<UsageWindow> => {
  const sorted = [...windows].sort((left, right) => left.startMs - right.startMs);
  const merged: Array<UsageWindow> = [];
  for (const window of sorted) {
    const previous = merged[merged.length - 1];
    if (previous === undefined || (previous.endMs !== null && window.startMs > previous.endMs)) {
      merged.push(window);
      continue;
    }
    merged[merged.length - 1] = {
      startMs: previous.startMs,
      endMs:
        previous.endMs === null || window.endMs === null
          ? null
          : Math.max(previous.endMs, window.endMs),
    };
  }
  return merged;
};

export const resolveThreadUsageScope = Effect.fn("resolveThreadUsageScope")(function* (
  reader: ThreadUsageScopeReader,
  rootThreadId: ThreadId,
) {
  const recordsByThread = new Map<ThreadId, ThreadUsageRecords>();
  const transfersByThread = new Map<ThreadId, ReadonlyArray<OrchestrationV2ContextTransfer>>();
  const sentMessagesByThread = new Map<ThreadId, ReadonlyArray<SentMessage>>();
  const runStartsByThread = new Map<ThreadId, Array<RunStart>>();
  const scopes = new Map<ThreadId, ScopeEntry>();
  const pending: Array<PendingScope> = [{ threadId: rootThreadId, all: true, runIds: [] }];
  const remoteTaskIds = new Set<NodeId>();
  const inferredTaskIds = new Set<NodeId>();

  for (let pendingIndex = 0; pendingIndex < pending.length; pendingIndex += 1) {
    const request = pending[pendingIndex];
    if (request === undefined) continue;

    let records = recordsByThread.get(request.threadId);
    if (records === undefined) {
      records = yield* reader.getThreadRecords(request.threadId, THREAD_USAGE_FIELDS);
      recordsByThread.set(request.threadId, records);
    }

    let scope = scopes.get(request.threadId);
    if (scope === undefined) {
      scope = { all: false, runIds: new Set() };
      scopes.set(request.threadId, scope);
    }
    if (scope.all) continue;

    const newRunIds = new Set<RunId>();
    const availableRunIds = new Set(records.runs.map((run) => run.id));
    if (request.all) {
      for (const run of records.runs) {
        if (!scope.runIds.has(run.id)) newRunIds.add(run.id);
      }
      scope.all = true;
    } else {
      for (const runId of request.runIds) {
        if (availableRunIds.has(runId) && !scope.runIds.has(runId)) newRunIds.add(runId);
      }
    }
    if (newRunIds.size === 0 && !request.all) continue;

    for (const runId of newRunIds) scope.runIds.add(runId);
    let addedContinuation = true;
    while (addedContinuation) {
      addedContinuation = false;
      for (const run of records.runs) {
        const continuesInScope =
          (run.restartContinuationOfRunId !== undefined &&
            newRunIds.has(run.restartContinuationOfRunId)) ||
          (run.usageLimitContinuationOfRunId !== undefined &&
            newRunIds.has(run.usageLimitContinuationOfRunId));
        if (continuesInScope) {
          if (!scope.runIds.has(run.id)) {
            scope.runIds.add(run.id);
            newRunIds.add(run.id);
            addedContinuation = true;
          }
        }
      }
    }

    for (const task of records.subagents) {
      if (
        task.origin !== "app_owned" ||
        (!request.all && (task.runId === null || !newRunIds.has(task.runId)))
      ) {
        continue;
      }
      if (task.remoteChild !== undefined) {
        remoteTaskIds.add(task.id);
        continue;
      }
      if (task.childThreadId === null) continue;

      let childRunIds = recordsByThread
        .get(task.childThreadId)
        ?.runs.filter((run) => run.delegatedTaskId === task.id)
        .map((run) => run.id);
      if (childRunIds === undefined) {
        const childRecords = yield* reader.getThreadRecords(
          task.childThreadId,
          THREAD_USAGE_FIELDS,
        );
        recordsByThread.set(task.childThreadId, childRecords);
        childRunIds = childRecords.runs
          .filter((run) => run.delegatedTaskId === task.id)
          .map((run) => run.id);
      }
      if (childRunIds.length === 0) {
        let transfers = transfersByThread.get(request.threadId);
        if (transfers === undefined) {
          const transferRecords = yield* reader.getThreadRecords(request.threadId, [
            "contextTransfers",
          ]);
          transfers = transferRecords.contextTransfers;
          transfersByThread.set(request.threadId, transfers);
        }
        const exactRunIds: Array<RunId> = [];
        const untaggedRunIds: Array<RunId> = [];
        for (const transfer of transfers) {
          if (
            transfer.type !== "subagent_spawn" ||
            transfer.sourceThreadId !== request.threadId ||
            transfer.targetThreadId !== task.childThreadId ||
            transfer.targetRunId === null
          ) {
            continue;
          }
          if (transfer.sourcePoint.runId === task.runId) exactRunIds.push(transfer.targetRunId);
          else if (transfer.sourcePoint.runId === undefined)
            untaggedRunIds.push(transfer.targetRunId);
        }
        childRunIds = exactRunIds;
        if (exactRunIds.length === 0 && untaggedRunIds.length > 0) {
          childRunIds = untaggedRunIds;
          inferredTaskIds.add(task.id);
        }
        if (childRunIds.length === 0) {
          const provenRunIds = new Set(
            transfers.flatMap((transfer) =>
              transfer.type === "subagent_spawn" &&
              transfer.targetThreadId === task.childThreadId &&
              transfer.targetRunId !== null &&
              transfer.sourcePoint.runId !== undefined
                ? [transfer.targetRunId]
                : [],
            ),
          );
          const childRecords = recordsByThread.get(task.childThreadId);
          const firstRun = childRecords?.runs.find(
            (run) => run.delegatedTaskId === undefined && !provenRunIds.has(run.id),
          );
          if (firstRun !== undefined) {
            childRunIds = [firstRun.id];
            inferredTaskIds.add(task.id);
          }
        }
      }
      pending.push({ threadId: task.childThreadId, all: false, runIds: childRunIds });
    }

    let sentMessages = sentMessagesByThread.get(request.threadId);
    if (sentMessages === undefined) {
      sentMessages = yield* reader.listMessagesSentBy(request.threadId);
      sentMessagesByThread.set(request.threadId, sentMessages);
    }
    if (sentMessages.length === 0) continue;

    let senderRunStarts = runStartsByThread.get(request.threadId);
    if (senderRunStarts === undefined) {
      senderRunStarts = records.runs
        .flatMap((run) =>
          run.startedAt === null
            ? []
            : [
                {
                  runId: run.id,
                  ordinal: run.ordinal,
                  startMs: DateTime.toEpochMillis(run.startedAt),
                },
              ],
        )
        .sort(compareRunStarts);
      runStartsByThread.set(request.threadId, senderRunStarts);
    }
    for (const message of sentMessages) {
      if (!request.all) {
        const messageTime = DateTime.toEpochMillis(message.createdAt);
        const senderRun = senderRunStarts.findLast((run) => run.startMs <= messageTime);
        if (senderRun === undefined || !newRunIds.has(senderRun.runId)) continue;
      }

      let targetRecords = recordsByThread.get(message.threadId);
      if (targetRecords === undefined) {
        targetRecords = yield* reader.getThreadRecords(message.threadId, THREAD_USAGE_FIELDS);
        recordsByThread.set(message.threadId, targetRecords);
      }
      const targetRun =
        (message.runId === null
          ? undefined
          : targetRecords.runs.find((run) => run.id === message.runId)) ??
        targetRecords.runs.find((run) => run.userMessageId === message.messageId);
      if (targetRun !== undefined) {
        pending.push({ threadId: message.threadId, all: false, runIds: [targetRun.id] });
      }
    }
  }

  const rootRecords = recordsByThread.get(rootThreadId);
  const windowsBySession = new Map<string, Array<UsageWindow>>();
  const addWindow = (sessionId: string, window: UsageWindow) => {
    const windows = windowsBySession.get(sessionId);
    if (windows === undefined) windowsBySession.set(sessionId, [window]);
    else windows.push(window);
  };

  if (rootRecords !== undefined) {
    const rootStartMs = DateTime.toEpochMillis(rootRecords.thread.createdAt);
    const rootRunProviderThreadIds = new Set(
      rootRecords.runs.flatMap((run) =>
        run.providerThreadId === null ? [] : [run.providerThreadId],
      ),
    );
    const attemptsByProviderThread = Map.groupBy(
      rootRecords.attempts,
      (attempt) => attempt.providerThreadId,
    );
    const rootSessions = new Set<string>();
    for (const providerThread of rootRecords.providerThreads) {
      if (
        providerThread.appThreadId !== rootThreadId &&
        !rootRunProviderThreadIds.has(providerThread.id)
      ) {
        continue;
      }
      const nativeId = providerThread.nativeThreadRef?.nativeId;
      if (nativeId != null) rootSessions.add(nativeId);
      for (const attempt of attemptsByProviderThread.get(providerThread.id) ?? []) {
        if (attempt.nativeThreadId !== undefined) rootSessions.add(attempt.nativeThreadId);
      }
    }
    for (const sessionId of rootSessions) {
      addWindow(sessionId, { startMs: rootStartMs, endMs: null });
    }
  }

  for (const [threadId, scope] of scopes) {
    if (threadId === rootThreadId) continue;
    const records = recordsByThread.get(threadId);
    if (records === undefined) continue;

    const currentSessions = new Map(
      records.providerThreads.map((thread) => [thread.id, thread.nativeThreadRef?.nativeId]),
    );
    const startedAttemptsByRun = Map.groupBy(
      records.attempts.filter((attempt) => attempt.startedAt !== null),
      (attempt) => attempt.runId,
    );
    const startsBySession = new Map<string, Array<RunStart>>();
    const addStart = (
      runId: RunId,
      ordinal: number,
      sessionId: string | null | undefined,
      startedAt: DateTime.Utc | null,
    ) => {
      if (sessionId == null || startedAt === null) return;
      const start = { runId, ordinal, startMs: DateTime.toEpochMillis(startedAt) };
      const starts = startsBySession.get(sessionId);
      if (starts === undefined) startsBySession.set(sessionId, [start]);
      else starts.push(start);
    };

    for (const run of records.runs) {
      if (run.providerThreadId === null) continue;
      const attempts = startedAttemptsByRun.get(run.id);
      if (attempts === undefined) {
        addStart(run.id, run.ordinal, currentSessions.get(run.providerThreadId), run.startedAt);
        continue;
      }
      for (const attempt of attempts) {
        addStart(
          run.id,
          run.ordinal,
          attempt.nativeThreadId ?? currentSessions.get(attempt.providerThreadId),
          attempt.startedAt,
        );
      }
    }

    for (const [sessionId, starts] of startsBySession) {
      starts.sort(compareRunStarts);
      for (const [index, start] of starts.entries()) {
        if (!scope.runIds.has(start.runId)) continue;
        addWindow(sessionId, {
          startMs: start.startMs,
          endMs: starts[index + 1]?.startMs ?? null,
        });
      }
    }
  }

  const sessions = new Map<string, ReadonlyArray<UsageWindow>>();
  for (const [sessionId, windows] of windowsBySession) {
    sessions.set(sessionId, mergeWindows(windows));
  }

  const activeThreadIds: Array<ThreadId> = [];
  const activeThreadIdSet = new Set<ThreadId>();
  const instancesByThread = new Map<ThreadId, ReadonlySet<ProviderInstanceId>>();
  let settledAtMs: number | null = null;
  let activityMs = 0;
  let hasRunningCountedRun = false;
  for (const [threadId, scope] of scopes) {
    const records = recordsByThread.get(threadId);
    const instances = new Set<ProviderInstanceId>();
    for (const run of records?.runs ?? []) {
      if (!scope.runIds.has(run.id)) continue;
      if (
        threadId !== rootThreadId &&
        run.completedAt === null &&
        !activeThreadIdSet.has(threadId)
      ) {
        activeThreadIdSet.add(threadId);
        activeThreadIds.push(threadId);
      }
      if (run.startedAt !== null) {
        instances.add(run.providerInstanceId);
        if (run.completedAt === null) hasRunningCountedRun = true;
        const startMs = DateTime.toEpochMillis(run.startedAt);
        settledAtMs = settledAtMs === null ? startMs : Math.max(settledAtMs, startMs);
        activityMs = Math.max(activityMs, startMs);
      }
      if (run.completedAt !== null) {
        const completedMs = DateTime.toEpochMillis(run.completedAt);
        settledAtMs = settledAtMs === null ? completedMs : Math.max(settledAtMs, completedMs);
        activityMs = Math.max(activityMs, completedMs);
      }
    }
    instancesByThread.set(threadId, instances);
  }

  return {
    sessions,
    threads:
      1 +
      [...scopes].filter(([threadId, scope]) => threadId !== rootThreadId && scope.runIds.size > 0)
        .length,
    remoteTasks: remoteTaskIds.size,
    inferredTasks: inferredTaskIds.size,
    activeThreadIds,
    instancesByThread,
    settledAtMs: hasRunningCountedRun ? null : (settledAtMs ?? 0),
    activityMs,
  } satisfies ThreadUsageScope;
});
