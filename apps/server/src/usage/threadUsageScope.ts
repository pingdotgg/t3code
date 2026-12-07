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
export type UsageSessionsByInstance = ReadonlyMap<ProviderInstanceId, UsageSessions>;

export interface ThreadUsageScopeReader {
  readonly getThreadRecords: ProjectionStoreV2Shape["getThreadRecords"];
  readonly listMessagesSentBy: (
    senderThreadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<SentMessage>, ProjectionStoreV2Error>;
}

export interface ThreadUsageScope {
  readonly sessionsByInstance: UsageSessionsByInstance;
  readonly threads: number;
  readonly remoteTasks: number;
  readonly inferredTasks: number;
  readonly activeThreadIds: ReadonlyArray<ThreadId>;
  readonly instancesByThread: ReadonlyMap<ThreadId, ReadonlySet<ProviderInstanceId>>;
  readonly settledAtMs: number | null;
  readonly activityMs: number;
  readonly completedRunIds: ReadonlyArray<RunId>;
}

const THREAD_USAGE_FIELDS = ["runs", "attempts", "providerThreads", "subagents"] as const;
type ThreadUsageRecords = ProjectionRecords<(typeof THREAD_USAGE_FIELDS)[number]>;
type RunStart = { readonly runId: RunId; readonly ordinal: number; readonly startMs: number };
type TargetRunIndex = {
  readonly runsById: ReadonlyMap<RunId, ThreadUsageRecords["runs"][number]>;
  readonly firstRunByUserMessageId: ReadonlyMap<MessageId, ThreadUsageRecords["runs"][number]>;
};
type ScopeEntry = { all: boolean; readonly runIds: Set<RunId> };
type PendingScope = {
  readonly threadId: ThreadId;
  readonly all: boolean;
  readonly runIds: ReadonlyArray<RunId>;
};

const compareRunStarts = (left: RunStart, right: RunStart) =>
  left.startMs - right.startMs || left.ordinal - right.ordinal;

const buildTargetRunIndex = (runs: ThreadUsageRecords["runs"]): TargetRunIndex => {
  const runsById = new Map<RunId, ThreadUsageRecords["runs"][number]>();
  const firstRunByUserMessageId = new Map<MessageId, ThreadUsageRecords["runs"][number]>();
  for (const run of runs) {
    runsById.set(run.id, run);
    if (!firstRunByUserMessageId.has(run.userMessageId)) {
      firstRunByUserMessageId.set(run.userMessageId, run);
    }
  }
  return { runsById, firstRunByUserMessageId };
};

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
  resolveSessionId?: (instanceId: ProviderInstanceId, sessionId: string) => Effect.Effect<string>,
) {
  const recordsByThread = new Map<ThreadId, ThreadUsageRecords>();
  const transfersByThread = new Map<ThreadId, ReadonlyArray<OrchestrationV2ContextTransfer>>();
  const sentMessagesByThread = new Map<ThreadId, ReadonlyArray<SentMessage>>();
  const runStartsByThread = new Map<ThreadId, Array<RunStart>>();
  const targetRunIndexByThread = new Map<ThreadId, TargetRunIndex>();
  const reloadedTargetThreads = new Set<ThreadId>();
  const resolvedSessionIds = new Map<string, string>();
  const scopes = new Map<ThreadId, ScopeEntry>();
  const pending: Array<PendingScope> = [{ threadId: rootThreadId, all: true, runIds: [] }];
  const remoteTaskIds = new Set<NodeId>();
  const inferredTaskIds = new Set<NodeId>();
  const canonicalSessionId = Effect.fnUntraced(function* (
    instanceId: ProviderInstanceId,
    sessionId: string,
  ) {
    const key = `${instanceId}\0${sessionId}`;
    const cached = resolvedSessionIds.get(key);
    if (cached !== undefined) return cached;
    const resolved =
      resolveSessionId === undefined ? sessionId : yield* resolveSessionId(instanceId, sessionId);
    resolvedSessionIds.set(key, resolved);
    return resolved;
  });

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
    const isInitialAll = request.all && !scope.all;
    if (scope.all && !request.all) continue;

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
    if (newRunIds.size === 0 && !isInitialAll) continue;

    const loadedRunIds = new Set(records.runs.map((run) => run.id));
    const runWorklist = [...newRunIds];
    for (const runId of newRunIds) scope.runIds.add(runId);
    while (runWorklist.length > 0) {
      const selectedParents = new Set(runWorklist.splice(0));
      let addedContinuation = true;
      while (addedContinuation) {
        addedContinuation = false;
        for (const run of records.runs) {
          const continuesInScope =
            (run.restartContinuationOfRunId !== undefined &&
              selectedParents.has(run.restartContinuationOfRunId)) ||
            (run.usageLimitContinuationOfRunId !== undefined &&
              selectedParents.has(run.usageLimitContinuationOfRunId));
          if (continuesInScope && !scope.runIds.has(run.id)) {
            scope.runIds.add(run.id);
            newRunIds.add(run.id);
            selectedParents.add(run.id);
            runWorklist.push(run.id);
            addedContinuation = true;
          }
        }
      }

      if (request.all) continue;
      const { messages } = yield* reader.getThreadRecords(request.threadId, ["messages"], {
        messageDelegatedCompletionParentRunIds: [...selectedParents],
      });
      for (const message of messages) {
        if (
          message.runId === null ||
          !loadedRunIds.has(message.runId) ||
          message.delegatedCompletion === undefined ||
          !selectedParents.has(message.delegatedCompletion.parentRunId) ||
          scope.runIds.has(message.runId)
        ) {
          continue;
        }
        scope.runIds.add(message.runId);
        newRunIds.add(message.runId);
        runWorklist.push(message.runId);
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
        let transfers = transfersByThread.get(task.childThreadId);
        if (transfers === undefined) {
          const transferRecords = yield* reader.getThreadRecords(task.childThreadId, [
            "contextTransfers",
          ]);
          transfers = transferRecords.contextTransfers;
          transfersByThread.set(task.childThreadId, transfers);
        }
        const childRecords = recordsByThread.get(task.childThreadId);
        const otherTaskRunIds = new Set(
          childRecords?.runs.flatMap((run) =>
            run.delegatedTaskId !== undefined && run.delegatedTaskId !== task.id ? [run.id] : [],
          ) ?? [],
        );
        const exactRunIds: Array<RunId> = [];
        const untaggedRunIds: Array<RunId> = [];
        const taggedOtherParentRunIds = new Set<RunId>();
        for (const transfer of transfers) {
          if (
            transfer.type !== "subagent_spawn" ||
            transfer.targetThreadId !== task.childThreadId ||
            transfer.targetRunId === null
          ) {
            continue;
          }
          if (
            transfer.sourcePoint.runId !== undefined &&
            (transfer.sourceThreadId !== request.threadId ||
              transfer.sourcePoint.runId !== task.runId)
          ) {
            taggedOtherParentRunIds.add(transfer.targetRunId);
          }
          if (transfer.sourceThreadId !== request.threadId) continue;
          if (otherTaskRunIds.has(transfer.targetRunId)) continue;
          if (transfer.sourcePoint.runId === task.runId) exactRunIds.push(transfer.targetRunId);
          else if (transfer.sourcePoint.runId === undefined)
            untaggedRunIds.push(transfer.targetRunId);
        }
        childRunIds = exactRunIds;
        if (exactRunIds.length === 0) {
          const eligibleUntaggedRunIds = untaggedRunIds.filter(
            (runId) => !taggedOtherParentRunIds.has(runId),
          );
          if (eligibleUntaggedRunIds.length > 0) {
            childRunIds = eligibleUntaggedRunIds;
            inferredTaskIds.add(task.id);
          }
        }
        if (childRunIds.length === 0) {
          const firstRun = childRecords?.runs.find(
            (run) => run.delegatedTaskId === undefined && !taggedOtherParentRunIds.has(run.id),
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
      const hadCachedRecords = targetRecords !== undefined;
      if (targetRecords === undefined) {
        targetRecords = yield* reader.getThreadRecords(message.threadId, THREAD_USAGE_FIELDS);
        recordsByThread.set(message.threadId, targetRecords);
      }
      let targetRunIndex = targetRunIndexByThread.get(message.threadId);
      if (targetRunIndex === undefined) {
        targetRunIndex = buildTargetRunIndex(targetRecords.runs);
        targetRunIndexByThread.set(message.threadId, targetRunIndex);
      }
      if (
        hadCachedRecords &&
        message.runId !== null &&
        !targetRunIndex.runsById.has(message.runId) &&
        !reloadedTargetThreads.has(message.threadId)
      ) {
        reloadedTargetThreads.add(message.threadId);
        targetRecords = yield* reader.getThreadRecords(message.threadId, THREAD_USAGE_FIELDS);
        recordsByThread.set(message.threadId, targetRecords);
        runStartsByThread.delete(message.threadId);
        targetRunIndex = buildTargetRunIndex(targetRecords.runs);
        targetRunIndexByThread.set(message.threadId, targetRunIndex);
        if (scopes.get(message.threadId)?.all) {
          pending.push({ threadId: message.threadId, all: true, runIds: [] });
        }
      }
      const targetRun =
        (message.runId !== null ? targetRunIndex.runsById.get(message.runId) : undefined) ??
        targetRunIndex.firstRunByUserMessageId.get(message.messageId);
      if (
        targetRun !== undefined &&
        (targetRun.startedAt === null ||
          DateTime.toEpochMillis(targetRun.startedAt) >= DateTime.toEpochMillis(message.createdAt))
      ) {
        pending.push({ threadId: message.threadId, all: false, runIds: [targetRun.id] });
      }
    }
  }

  const rootRecords = recordsByThread.get(rootThreadId);
  const windowsByInstance = new Map<ProviderInstanceId, Map<string, Array<UsageWindow>>>();
  const addWindow = (instanceId: ProviderInstanceId, sessionId: string, window: UsageWindow) => {
    let windowsBySession = windowsByInstance.get(instanceId);
    if (windowsBySession === undefined) {
      windowsBySession = new Map();
      windowsByInstance.set(instanceId, windowsBySession);
    }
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
    const rootSessions = new Map<ProviderInstanceId, Set<string>>();
    // Per-session bookkeeping shares the scope resolver's span.
    const addRootSession = Effect.fnUntraced(function* (
      instanceId: ProviderInstanceId,
      sessionId: string | null | undefined,
    ) {
      if (sessionId == null) return;
      const resolvedSessionId = yield* canonicalSessionId(instanceId, sessionId);
      let sessions = rootSessions.get(instanceId);
      if (sessions === undefined) {
        sessions = new Set();
        rootSessions.set(instanceId, sessions);
      }
      sessions.add(resolvedSessionId);
    });
    for (const providerThread of rootRecords.providerThreads) {
      if (
        providerThread.appThreadId !== rootThreadId &&
        !rootRunProviderThreadIds.has(providerThread.id)
      ) {
        continue;
      }
      const nativeId = providerThread.nativeThreadRef?.nativeId;
      yield* addRootSession(providerThread.providerInstanceId, nativeId);
    }
    for (const [providerThreadId, attempts] of attemptsByProviderThread) {
      const providerThread = rootRecords.providerThreads.find(
        (candidate) => candidate.id === providerThreadId,
      );
      for (const attempt of attempts) {
        yield* addRootSession(
          attempt.providerInstanceId,
          attempt.nativeThreadId ?? providerThread?.nativeThreadRef?.nativeId,
        );
      }
    }
    for (const [instanceId, sessions] of rootSessions) {
      for (const sessionId of sessions) {
        addWindow(instanceId, sessionId, { startMs: rootStartMs, endMs: null });
      }
    }
  }

  for (const [threadId, scope] of scopes) {
    if (threadId === rootThreadId) continue;
    const records = recordsByThread.get(threadId);
    if (records === undefined) continue;

    const currentSessions = new Map(
      records.providerThreads.map((thread) => [
        thread.id,
        { instanceId: thread.providerInstanceId, sessionId: thread.nativeThreadRef?.nativeId },
      ]),
    );
    const startedAttemptsByRun = Map.groupBy(
      records.attempts.filter((attempt) => attempt.startedAt !== null),
      (attempt) => attempt.runId,
    );
    const startsByInstance = new Map<ProviderInstanceId, Map<string, Array<RunStart>>>();
    const addStart = (
      instanceId: ProviderInstanceId,
      runId: RunId,
      ordinal: number,
      sessionId: string | null | undefined,
      startedAt: DateTime.Utc | null,
    ) => {
      if (sessionId == null || startedAt === null) return;
      const start = { runId, ordinal, startMs: DateTime.toEpochMillis(startedAt) };
      let startsBySession = startsByInstance.get(instanceId);
      if (startsBySession === undefined) {
        startsBySession = new Map();
        startsByInstance.set(instanceId, startsBySession);
      }
      const starts = startsBySession.get(sessionId);
      if (starts === undefined) startsBySession.set(sessionId, [start]);
      else starts.push(start);
    };

    for (const run of records.runs) {
      if (run.providerThreadId === null) continue;
      const attempts = startedAttemptsByRun.get(run.id);
      if (attempts === undefined) {
        const session = currentSessions.get(run.providerThreadId);
        const sessionId = session?.sessionId;
        addStart(
          session?.instanceId ?? run.providerInstanceId,
          run.id,
          run.ordinal,
          sessionId == null
            ? sessionId
            : yield* canonicalSessionId(session?.instanceId ?? run.providerInstanceId, sessionId),
          run.startedAt,
        );
        continue;
      }
      for (const attempt of attempts) {
        const sessionId =
          attempt.nativeThreadId ?? currentSessions.get(attempt.providerThreadId)?.sessionId;
        addStart(
          attempt.providerInstanceId,
          run.id,
          run.ordinal,
          sessionId == null
            ? sessionId
            : yield* canonicalSessionId(attempt.providerInstanceId, sessionId),
          attempt.startedAt,
        );
      }
    }

    for (const [instanceId, startsBySession] of startsByInstance) {
      for (const [sessionId, starts] of startsBySession) {
        starts.sort(compareRunStarts);
        for (const [index, start] of starts.entries()) {
          if (!scope.runIds.has(start.runId)) continue;
          addWindow(instanceId, sessionId, {
            startMs: start.startMs,
            endMs: starts[index + 1]?.startMs ?? null,
          });
        }
      }
    }
  }

  const sessionsByInstance = new Map<ProviderInstanceId, UsageSessions>();
  for (const [instanceId, windowsBySession] of windowsByInstance) {
    const sessions = new Map<string, ReadonlyArray<UsageWindow>>();
    for (const [sessionId, windows] of windowsBySession) {
      sessions.set(sessionId, mergeWindows(windows));
    }
    sessionsByInstance.set(instanceId, sessions);
  }

  const activeThreadIds: Array<ThreadId> = [];
  const activeThreadIdSet = new Set<ThreadId>();
  const instancesByThread = new Map<ThreadId, ReadonlySet<ProviderInstanceId>>();
  const completedRunIds = new Set<RunId>();
  let settledAtMs: number | null = null;
  let activityMs = 0;
  let hasRunningCountedRun = false;
  for (const [threadId, scope] of scopes) {
    const records = recordsByThread.get(threadId);
    const instances = new Set<ProviderInstanceId>();
    for (const run of records?.runs ?? []) {
      if (!scope.all && !scope.runIds.has(run.id)) continue;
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
        completedRunIds.add(run.id);
        const completedMs = DateTime.toEpochMillis(run.completedAt);
        settledAtMs = settledAtMs === null ? completedMs : Math.max(settledAtMs, completedMs);
        activityMs = Math.max(activityMs, completedMs);
      }
    }
    for (const attempt of records?.attempts ?? []) {
      if ((scope.all || scope.runIds.has(attempt.runId)) && attempt.startedAt !== null) {
        instances.add(attempt.providerInstanceId);
      }
    }
    instancesByThread.set(threadId, instances);
  }

  return {
    sessionsByInstance,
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
    completedRunIds: [...completedRunIds].sort(),
  } satisfies ThreadUsageScope;
});
