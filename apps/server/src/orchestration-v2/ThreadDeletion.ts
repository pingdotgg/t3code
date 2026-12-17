import type {
  OrchestrationV2Command,
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";

export interface ThreadDeletionPlan {
  readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  readonly effects: ReadonlyArray<PendingOrchestrationEffectV2>;
}

export const planThreadDeletion = Effect.fn("ThreadDeletion.planThreadDeletion")(function* (input: {
  readonly command: Extract<OrchestrationV2Command, { readonly type: "thread.delete" }>;
  readonly projection: Pick<
    OrchestrationV2ThreadProjection,
    | "thread"
    | "runs"
    | "attempts"
    | "nodes"
    | "providerTurns"
    | "runtimeRequests"
    | "subagents"
    | "providerSessions"
    | "providerThreads"
  >;
  readonly attachmentIds: ReadonlyArray<string>;
  readonly now: DateTime.Utc;
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
}): Effect.fn.Return<ThreadDeletionPlan, IdAllocator.IdAllocatorV2Error> {
  const { command, projection, now, idAllocator } = input;
  const events: Array<OrchestrationV2DomainEvent> = [];
  const effects: Array<PendingOrchestrationEffectV2> = [];
  let current = projection;
  const emitEvent = Effect.fn("ThreadDeletion.emitEvent")(function* <
    Event extends OrchestrationV2DomainEvent,
  >(event: Omit<Event, "id">) {
    const id = yield* idAllocator.allocate.event({
      threadId: event.threadId,
      commandId: command.commandId,
    });
    const withId = { ...event, id } as Event;
    events.push(withId);
    if (withId.type === "run.updated") {
      current = {
        ...current,
        runs: current.runs.map((run) => (run.id === withId.payload.id ? withId.payload : run)),
      };
    }
    if (withId.type === "subagent.updated") {
      current = {
        ...current,
        subagents: current.subagents.map((task) =>
          task.id === withId.payload.id ? withId.payload : task,
        ),
      };
    }
  });

  yield* emitEvent({
    type: "thread.deleted",
    threadId: command.threadId,
    providerInstanceId: projection.thread.providerInstanceId,
    occurredAt: now,
    payload: {
      ...projection.thread,
      deletedAt: projection.thread.deletedAt ?? now,
      titleRegeneration: null,
      updatedAt: now,
    },
  });

  const activeRuns = projection.runs.filter((run) =>
    ["preparing", "queued", "starting", "running", "waiting"].includes(run.status),
  );
  const activeRunById = new Map(activeRuns.map((run) => [run.id, run]));
  for (const run of activeRuns) {
    yield* emitEvent({
      type: "run.updated",
      threadId: command.threadId,
      runId: run.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: { ...run, status: "cancelled", queuePosition: null, completedAt: now },
    });
  }
  for (const attempt of projection.attempts) {
    const run = activeRunById.get(attempt.runId);
    if (run === undefined || (attempt.status !== "pending" && attempt.status !== "running")) {
      continue;
    }
    yield* emitEvent({
      type: "run-attempt.updated",
      threadId: command.threadId,
      runId: attempt.runId,
      nodeId: attempt.rootNodeId,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: { ...attempt, status: "cancelled", completedAt: now },
    });
  }
  for (const node of projection.nodes) {
    const run = node.runId === null ? undefined : activeRunById.get(node.runId);
    if (run === undefined || !["pending", "running", "waiting"].includes(node.status)) {
      continue;
    }
    yield* emitEvent({
      type: "node.updated",
      threadId: command.threadId,
      runId: run.id,
      nodeId: node.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: { ...node, status: "cancelled", completedAt: now },
    });
  }
  const activeRunByAttemptId = new Map(
    projection.attempts.flatMap((attempt) => {
      const run = activeRunById.get(attempt.runId);
      return run === undefined ? [] : [[attempt.id, run] as const];
    }),
  );
  for (const providerTurn of projection.providerTurns) {
    const run =
      providerTurn.runAttemptId === null
        ? undefined
        : activeRunByAttemptId.get(providerTurn.runAttemptId);
    if (
      run === undefined ||
      (providerTurn.status !== "pending" && providerTurn.status !== "running")
    ) {
      continue;
    }
    yield* emitEvent({
      type: "provider-turn.updated",
      threadId: command.threadId,
      runId: run.id,
      nodeId: providerTurn.nodeId,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: { ...providerTurn, status: "cancelled", completedAt: now },
    });
  }
  for (const request of projection.runtimeRequests.filter(
    (request) => request.status === "pending",
  )) {
    yield* emitEvent({
      type: "runtime-request.updated",
      threadId: command.threadId,
      nodeId: request.nodeId,
      occurredAt: now,
      payload: {
        ...request,
        status: "cancelled",
        responseCapability: { type: "not_resumable", reason: "The thread was deleted." },
        resolvedAt: now,
      },
    });
  }

  const cohortRunIds = new Set([
    ...current.runs.filter((run) => run.delegatedCompletion !== undefined).map((run) => run.id),
    ...current.subagents
      .filter((task) => task.origin === "app_owned" && task.runId !== null)
      .map((task) => task.runId!),
  ]);
  for (const parentRunId of cohortRunIds) {
    // Use the projected cancellation so disposing a cohort cannot revive its run.
    const parentRun = current.runs.find((run) => run.id === parentRunId);
    if (parentRun === undefined) continue;
    const cohort = parentRun.delegatedCompletion;
    const tasks = current.subagents.filter(
      (task) => task.origin === "app_owned" && task.runId === parentRunId,
    );
    yield* emitEvent({
      type: "run.updated",
      threadId: parentRun.threadId,
      runId: parentRun.id,
      ...(parentRun.rootNodeId === null ? {} : { nodeId: parentRun.rootNodeId }),
      providerInstanceId: parentRun.providerInstanceId,
      occurredAt: now,
      payload: {
        ...parentRun,
        delegatedCompletion: {
          disposition: "disposed",
          nextGeneration: cohort?.nextGeneration ?? 1,
          delivery: null,
        },
      },
    });
    for (const task of tasks) {
      if (
        task.completionDelivery?.state === "acknowledged" ||
        task.completionDelivery?.state === "delivered" ||
        task.completionDelivery?.state === "disposed"
      ) {
        continue;
      }
      yield* emitEvent({
        type: "subagent.updated",
        threadId: parentRun.threadId,
        ...(task.runId === null ? {} : { runId: task.runId }),
        nodeId: task.id,
        driver: task.driver,
        providerInstanceId: task.providerInstanceId,
        occurredAt: now,
        payload: {
          ...task,
          completionDelivery: { state: "disposed", observedByRunId: null },
          updatedAt: now,
        },
      });
    }
  }

  for (const session of projection.providerSessions) {
    // An errored session can still own a reusable live runtime.
    if (session.status === "stopped") continue;
    yield* emitEvent({
      type: "provider-session.detached",
      threadId: command.threadId,
      driver: session.driver,
      providerInstanceId: session.providerInstanceId,
      occurredAt: now,
      payload: {
        providerSessionId: session.id,
        detachedAt: now,
        reason: "Thread deleted.",
      },
    });
    effects.push({
      id: `effect:${command.commandId}:provider-session.detach:${session.id}`,
      commandId: command.commandId,
      threadId: command.threadId,
      request: {
        type: "provider-session.detach",
        providerSessionId: session.id,
        detail: "Thread deleted.",
        revokeMcpCredential: true,
      },
    });
  }
  // Delegated work's provider threads (ownerNodeId set) belong to the agent's own subagents.
  // An imported session predates T3; it stays for re-import or Native sessions → Delete.
  const nativeSessions = new Map(
    projection.providerThreads.flatMap((providerThread) => {
      const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
      if (!nativeThreadId || providerThread.ownerNodeId !== null) return [];
      const { providerInstanceId } = providerThread;
      const importedId = idAllocator.derive.providerThread({
        driver: providerThread.driver,
        providerInstanceId,
        nativeThreadId,
      });
      if (
        providerThread.id === importedId ||
        providerThread.id ===
          IdAllocator.deriveReimportedProviderThread(importedId, command.threadId)
      ) {
        return [];
      }
      return [
        [`${providerInstanceId}\u0000${nativeThreadId}`, { providerInstanceId, nativeThreadId }],
      ];
    }),
  );
  if (nativeSessions.size > 0) {
    effects.push({
      id: `effect:${command.commandId}:provider-native-sessions.delete`,
      commandId: command.commandId,
      threadId: command.threadId,
      request: {
        type: "provider-native-sessions.delete",
        projectId: projection.thread.projectId,
        sessions: Array.from(nativeSessions.values()),
      },
    });
  }
  effects.push({
    id: `effect:${command.commandId}:scheduled-tasks.cleanup`,
    commandId: command.commandId,
    threadId: command.threadId,
    request: { type: "scheduled-tasks.cleanup" },
  });
  effects.push({
    id: `effect:${command.commandId}:terminal.cleanup`,
    commandId: command.commandId,
    threadId: command.threadId,
    request: { type: "terminal.cleanup" },
  });
  effects.push({
    id: `effect:${command.commandId}:preview.cleanup`,
    commandId: command.commandId,
    threadId: command.threadId,
    request: { type: "preview.cleanup" },
  });
  const attachmentIds = Array.from(new Set(input.attachmentIds));
  if (attachmentIds.length > 0) {
    effects.push({
      id: `effect:${command.commandId}:attachment.cleanup`,
      commandId: command.commandId,
      threadId: command.threadId,
      request: { type: "attachment.cleanup", attachmentIds },
    });
  }
  effects.push({
    id: `effect:${command.commandId}:thread-content.purge`,
    commandId: command.commandId,
    threadId: command.threadId,
    request: { type: "thread-content.purge" },
  });
  return { events, effects };
});
