import type {
  MessageId,
  NodeId,
  OrchestrationV2ContextTransfer,
  OrchestrationV2Run,
  ProviderThreadId,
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

export type UsageSessions = ReadonlyMap<string, ReadonlyArray<UsageWindow>>;

export interface ThreadUsageScopeReader {
  readonly getThreadRecords: ProjectionStoreV2Shape["getThreadRecords"];
  readonly listMessagesSentBy: (senderThreadId: ThreadId) => Effect.Effect<
    ReadonlyArray<{
      readonly threadId: ThreadId;
      readonly messageId: MessageId;
      readonly createdAt: DateTime.Utc;
    }>,
    ProjectionStoreV2Error
  >;
}

export interface ThreadUsageScope {
  readonly sessions: UsageSessions;
  readonly threads: number;
  readonly remoteTasks: number;
  readonly inferredTasks: number;
}

type ThreadUsageRecords = ProjectionRecords<"runs" | "providerThreads" | "subagents">;
type ScopeEntry = { all: boolean; readonly runIds: Set<RunId> };
type PendingScope = {
  readonly threadId: ThreadId;
  readonly all: boolean;
  readonly runIds: ReadonlyArray<RunId>;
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
) {
  const recordsByThread = new Map<ThreadId, ThreadUsageRecords>();
  const transfersByThread = new Map<ThreadId, ReadonlyArray<OrchestrationV2ContextTransfer>>();
  const scopes = new Map<ThreadId, ScopeEntry>();
  const pending: Array<PendingScope> = [{ threadId: rootThreadId, all: true, runIds: [] }];
  const remoteTaskIds = new Set<NodeId>();
  const inferredTaskIds = new Set<NodeId>();

  for (let pendingIndex = 0; pendingIndex < pending.length; pendingIndex += 1) {
    const request = pending[pendingIndex];
    if (request === undefined) continue;

    let records = recordsByThread.get(request.threadId);
    if (records === undefined) {
      records = yield* reader.getThreadRecords(request.threadId, [
        "runs",
        "providerThreads",
        "subagents",
      ]);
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

    const newRuns = records.runs.filter((run) => newRunIds.has(run.id));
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
        const childRecords = yield* reader.getThreadRecords(task.childThreadId, [
          "runs",
          "providerThreads",
          "subagents",
        ]);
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
        const transferredRunIds = transfers
          .filter(
            (transfer) =>
              transfer.type === "subagent_spawn" &&
              transfer.sourceThreadId === request.threadId &&
              transfer.targetThreadId === task.childThreadId &&
              transfer.targetRunId !== null,
          )
          .flatMap((transfer) => (transfer.targetRunId === null ? [] : [transfer.targetRunId]));
        childRunIds = transferredRunIds;
      }
      if (childRunIds.length === 0) {
        const childRecords = recordsByThread.get(task.childThreadId);
        const firstRun = childRecords?.runs[0];
        if (firstRun !== undefined) {
          childRunIds = [firstRun.id];
          inferredTaskIds.add(task.id);
        }
      }
      pending.push({ threadId: task.childThreadId, all: false, runIds: childRunIds });
    }

    const sentMessages = yield* reader.listMessagesSentBy(request.threadId);
    for (const message of sentMessages) {
      const messageTime = DateTime.toEpochMillis(message.createdAt);
      const isInScope =
        request.all ||
        newRuns.some(
          (run) =>
            run.startedAt !== null &&
            DateTime.toEpochMillis(run.startedAt) <= messageTime &&
            (run.completedAt === null || DateTime.toEpochMillis(run.completedAt) >= messageTime),
        );
      if (!isInScope) continue;

      let targetRecords = recordsByThread.get(message.threadId);
      if (targetRecords === undefined) {
        targetRecords = yield* reader.getThreadRecords(message.threadId, [
          "runs",
          "providerThreads",
          "subagents",
        ]);
        recordsByThread.set(message.threadId, targetRecords);
      }
      const targetRun = targetRecords.runs.find((run) => run.userMessageId === message.messageId);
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
    for (const providerThread of rootRecords.providerThreads) {
      if (
        providerThread.appThreadId !== rootThreadId &&
        !rootRunProviderThreadIds.has(providerThread.id)
      ) {
        continue;
      }
      const nativeId = providerThread.nativeThreadRef?.nativeId;
      if (nativeId !== null && nativeId !== undefined) {
        addWindow(nativeId, { startMs: rootStartMs, endMs: null });
      }
    }
  }

  for (const [threadId, scope] of scopes) {
    if (threadId === rootThreadId) continue;
    const records = recordsByThread.get(threadId);
    if (records === undefined) continue;

    const providerThreads = new Map<ProviderThreadId, string>();
    for (const providerThread of records.providerThreads) {
      const nativeId = providerThread.nativeThreadRef?.nativeId;
      if (nativeId !== null && nativeId !== undefined)
        providerThreads.set(providerThread.id, nativeId);
    }
    const runsByProviderThread = new Map<
      ProviderThreadId,
      Array<{ readonly run: OrchestrationV2Run; readonly startMs: number }>
    >();
    for (const run of records.runs) {
      if (run.providerThreadId === null || run.startedAt === null) continue;
      const startedRun = { run, startMs: DateTime.toEpochMillis(run.startedAt) };
      const runs = runsByProviderThread.get(run.providerThreadId);
      if (runs === undefined) runsByProviderThread.set(run.providerThreadId, [startedRun]);
      else runs.push(startedRun);
    }
    for (const runs of runsByProviderThread.values()) {
      runs.sort(
        (left, right) => left.startMs - right.startMs || left.run.ordinal - right.run.ordinal,
      );
    }

    for (const run of records.runs) {
      if (!scope.runIds.has(run.id) || run.startedAt === null || run.providerThreadId === null)
        continue;
      const sessionId = providerThreads.get(run.providerThreadId);
      if (sessionId === undefined) continue;
      const sameSessionRuns = runsByProviderThread.get(run.providerThreadId) ?? [];
      const runStartMs = DateTime.toEpochMillis(run.startedAt);
      const nextRun =
        sameSessionRuns[sameSessionRuns.findIndex((candidate) => candidate.run.id === run.id) + 1];
      addWindow(sessionId, {
        startMs: runStartMs,
        endMs: nextRun?.startMs ?? null,
      });
    }
  }

  const sessions = new Map<string, ReadonlyArray<UsageWindow>>();
  for (const [sessionId, windows] of windowsBySession) {
    sessions.set(sessionId, mergeWindows(windows));
  }

  return {
    sessions,
    threads:
      1 +
      [...scopes].filter(([threadId, scope]) => threadId !== rootThreadId && scope.runIds.size > 0)
        .length,
    remoteTasks: remoteTaskIds.size,
    inferredTasks: inferredTaskIds.size,
  } satisfies ThreadUsageScope;
});
