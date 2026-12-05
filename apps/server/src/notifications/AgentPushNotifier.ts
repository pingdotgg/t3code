import {
  isListedThreadLineage,
  isProviderNativeSubagentThread,
  type RuntimeRequestId,
  type ThreadId,
} from "@l3tools/contracts";
import type { AgentAwarenessState, SubagentRequestAwareness } from "@l3tools/shared/agentAwareness";
import { makeDrainableWorker } from "@l3tools/shared/DrainableWorker";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type { AgentAwarenessThread } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { forkParked } from "../serverActivation.ts";
import { affectsAgentAttention, resolveAgentAttention } from "./agentAttention.ts";
import { ExpoPushSender } from "./ExpoPushSender.ts";
import { MobilePushDevices } from "./MobilePushDevices.ts";

// A run can end moments before its continuation starts; alert only a completion that holds.
export const COMPLETION_HOLD_MS = 5_000;

/**
 * What a push for this state is about, or null when it is not worth one. Each wait alerts once
 * per request, and each run's outcome once, so repeated events never repeat an alert.
 */
export function pushAlertKey(
  thread: Pick<AgentAwarenessThread, "latestRunId" | "pendingRuntimeRequest">,
  state: Pick<AgentAwarenessState, "phase"> | null,
  subagentRequestId: RuntimeRequestId | null = null,
): string | null {
  switch (state?.phase) {
    case "waiting_for_approval":
    case "waiting_for_input":
      return `wait:${thread.pendingRuntimeRequest?.id ?? subagentRequestId}`;
    case "completed":
    case "failed":
      return `${state.phase}:${thread.latestRunId}`;
    default:
      return null;
  }
}

/** A provider-native child asks on its parent, which reports it; others need the user here. */
function childRequestAwaitingUser(thread: AgentAwarenessThread): RuntimeRequestId | null {
  const request = thread.pendingRuntimeRequest;
  if (request === null || request.kind === "auth_refresh") return null;
  if (request.kind === "user_input" && request.userOnly !== true) return null;
  return thread.lineage.relationshipToParent === "subagent" &&
    !isProviderNativeSubagentThread(thread) &&
    thread.activityRunStatus != null
    ? request.id
    : null;
}

export class AgentPushNotifier extends Context.Service<
  AgentPushNotifier,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    /** Test seam: process one thread now. */
    readonly notifyThread: (threadId: ThreadId) => Effect.Effect<void>;
  }
>()("l3/notifications/AgentPushNotifier") {}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const devices = yield* MobilePushDevices;
  const sender = yield* ExpoPushSender;
  const scope = yield* Effect.scope;
  const startedAt = yield* Clock.currentTimeMillis;
  const sentKeys = new Map<ThreadId, string>();
  const heldCompletions = new Map<ThreadId, { readonly key: string; readonly until: number }>();
  const queued = new Set<ThreadId>();

  const readThread = (threadId: ThreadId) =>
    threads
      .getAgentAwarenessSnapshot(threadId)
      .pipe(Effect.map((snapshot) => snapshot.threads[0] ?? null));

  const findTopLevelThread = Effect.fnUntraced(function* (child: AgentAwarenessThread) {
    const seen = new Set<ThreadId>([child.id]);
    let current: AgentAwarenessThread | null = child;
    while (current !== null && !isListedThreadLineage(current.lineage)) {
      const parentId: ThreadId | null = current.lineage.parentThreadId;
      if (parentId === null || seen.has(parentId)) return null;
      seen.add(parentId);
      current = yield* readThread(parentId);
    }
    return current;
  });

  let enqueue: (threadId: ThreadId) => Effect.Effect<void> = () => Effect.void;

  const processThread = Effect.fn("AgentPushNotifier.processThread")(function* (
    threadId: ThreadId,
  ) {
    queued.delete(threadId);
    const tokens = yield* devices.listTokens;
    if (tokens.length === 0) return;
    const changed = yield* readThread(threadId);
    if (changed === null) return;

    let thread = changed;
    let subagentRequest: SubagentRequestAwareness | null = null;
    if (!isListedThreadLineage(changed.lineage)) {
      const requestId = childRequestAwaitingUser(changed);
      if (requestId === null) return;
      const topLevel = yield* findTopLevelThread(changed);
      if (topLevel === null) return;
      thread = topLevel;
      subagentRequest = {
        requestId,
        updatedAt: changed.updatedAt,
        waitsForInput: changed.pendingRuntimeRequest?.kind === "user_input",
      };
    }
    if (thread.archivedAt !== null) return;
    const project = yield* projects.getById(thread.projectId);
    if (Option.isNone(project)) return;
    const environmentId = yield* serverEnvironment.getEnvironmentId;
    const state = resolveAgentAttention({
      environmentId,
      thread,
      project: project.value,
      pendingSubagentRequest: subagentRequest,
    });
    const key = state === null ? null : pushAlertKey(thread, state, subagentRequest?.requestId);
    if (state === null || key === null) {
      heldCompletions.delete(thread.id);
      return;
    }
    if (sentKeys.get(thread.id) === key) return;
    if (state.phase === "completed" || state.phase === "failed") {
      // An outcome from before this server started was already the user's to see.
      const completedAt =
        thread.latestRunCompletedAt == null
          ? 0
          : DateTime.toEpochMillis(thread.latestRunCompletedAt);
      if (completedAt < startedAt) return;
    }
    if (state.phase === "completed") {
      const now = yield* Clock.currentTimeMillis;
      const held = heldCompletions.get(thread.id);
      if (held?.key !== key) {
        heldCompletions.set(thread.id, { key, until: now + COMPLETION_HOLD_MS });
        yield* Effect.sleep(COMPLETION_HOLD_MS).pipe(
          Effect.andThen(enqueue(thread.id)),
          Effect.forkIn(scope),
        );
        return;
      }
      if (now < held.until) return;
    }
    heldCompletions.delete(thread.id);
    sentKeys.set(thread.id, key);
    yield* sender.send(
      tokens.map((to) => ({
        to,
        title: state.threadTitle,
        body: `${state.headline} · ${state.projectTitle}`,
        data: { deepLink: state.deepLink, environmentId, threadId: thread.id },
      })),
    );
  });

  const worker = yield* makeDrainableWorker((threadId: ThreadId) =>
    processThread(threadId).pipe(
      Effect.catch((error) =>
        Effect.logWarning("agent push skipped; thread state unavailable", {
          threadId,
          error: error.message,
        }),
      ),
    ),
  );
  // One queued read per thread: a burst of events for it collapses into one check.
  enqueue = (threadId) =>
    Effect.suspend(() => {
      if (queued.has(threadId)) return Effect.void;
      queued.add(threadId);
      return worker.enqueue(threadId);
    }).pipe(Effect.uninterruptible);

  return AgentPushNotifier.of({
    start: Effect.fn("AgentPushNotifier.start")(function* () {
      yield* forkParked(
        Stream.runForEach(threads.streamDomainEvents, (event) =>
          affectsAgentAttention(event) ? enqueue(event.threadId) : Effect.void,
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("agent push notifier stopped", { cause: String(cause) }),
          ),
        ),
      );
    }),
    notifyThread: Effect.fn("AgentPushNotifier.notifyThread")(function* (threadId) {
      yield* enqueue(threadId);
      yield* worker.drain;
    }),
  });
});

export const layer = Layer.effect(AgentPushNotifier, make);
