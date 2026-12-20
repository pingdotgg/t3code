import {
  isListedThreadLineage,
  type OrchestrationV2DomainEvent,
  type ThreadId,
} from "@t3tools/contracts";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import {
  threadPullRequestKeyOf,
  threadPullRequestsOf,
} from "../sourceControl/threadPullRequests.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  pullRequestLifecycleState,
  pullRequestStateMapOf,
  resolvedPullRequestStateSignature,
  type PullRequestLifecycleState,
} from "./threadDeliveryStatusPullRequests.ts";
import * as ThreadDeliveryStatusService from "./ThreadDeliveryStatusService.ts";

// Coalesce multi-PR bursts on one thread (such as a stacked merge) into a single classification.
const PULL_REQUEST_RECLASSIFY_DEBOUNCE = Duration.seconds(3);

export class ThreadDeliveryStatusPullRequestReactor extends Context.Service<
  ThreadDeliveryStatusPullRequestReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly drain: Effect.Effect<void>;
  }
>()("t3/orchestration-v2/ThreadDeliveryStatusPullRequestReactor") {}

const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const deliveryStatus = yield* ThreadDeliveryStatusService.ThreadDeliveryStatusService;

  const threadStates = new Map<ThreadId, Map<string, PullRequestLifecycleState>>();
  const baselineSignatures = new Map<ThreadId, string>();
  const queuedThreads = new Set<ThreadId>();
  const pendingTokens = new Map<ThreadId, number>();
  const pendingDebounces = new Map<
    ThreadId,
    { readonly fiber: Fiber.Fiber<void>; readonly token: number }
  >();
  const debounceFibers = yield* FiberSet.make<void>();
  let nextDebounceToken = 0;

  const currentSignature = (threadId: ThreadId): string => {
    const states = threadStates.get(threadId);
    return states === undefined ? "" : resolvedPullRequestStateSignature(states);
  };

  const worker = yield* makeDrainableWorker((threadId: ThreadId) =>
    Effect.gen(function* () {
      queuedThreads.delete(threadId);
      const targetSignature = currentSignature(threadId);
      if ((baselineSignatures.get(threadId) ?? "") === targetSignature) return;
      yield* deliveryStatus.reclassifyForPullRequestChange(threadId);
      if (targetSignature === "" && !threadStates.has(threadId)) {
        baselineSignatures.delete(threadId);
      } else {
        baselineSignatures.set(threadId, targetSignature);
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Thread delivery status PR reclassification skipped", {
              threadId,
              cause,
            }),
      ),
    ),
  );

  const enqueueThread = (threadId: ThreadId) =>
    Effect.suspend(() => {
      if (queuedThreads.has(threadId)) return Effect.void;
      queuedThreads.add(threadId);
      return worker.enqueue(threadId);
    });

  const cancelDebounce = (threadId: ThreadId) =>
    Effect.suspend(() => {
      pendingTokens.delete(threadId);
      const pending = pendingDebounces.get(threadId);
      if (pending === undefined) return Effect.void;
      pendingDebounces.delete(threadId);
      return Fiber.interrupt(pending.fiber);
    });

  // Per-event debounce helper called from handleEvent; actual reclassifications carry their own spans.
  const scheduleReclassify = Effect.fnUntraced(function* (threadId: ThreadId) {
    yield* cancelDebounce(threadId);
    if ((baselineSignatures.get(threadId) ?? "") === currentSignature(threadId)) {
      return;
    }
    const token = ++nextDebounceToken;
    pendingTokens.set(threadId, token);
    const fiber = yield* FiberSet.run(
      debounceFibers,
      Effect.sleep(PULL_REQUEST_RECLASSIFY_DEBOUNCE).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            if (pendingTokens.get(threadId) !== token) return Effect.void;
            pendingTokens.delete(threadId);
            if (pendingDebounces.get(threadId)?.token === token) {
              pendingDebounces.delete(threadId);
            }
            if ((baselineSignatures.get(threadId) ?? "") === currentSignature(threadId)) {
              return Effect.void;
            }
            return enqueueThread(threadId);
          }),
        ),
      ),
    );
    if (pendingTokens.get(threadId) === token) {
      pendingDebounces.set(threadId, { fiber, token });
    }
  });

  // Per-event stream handler; individual reclassifications carry their own spans.
  const handleEvent = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
    switch (event.type) {
      case "thread.deleted":
      case "thread.archived":
        threadStates.delete(event.threadId);
        baselineSignatures.delete(event.threadId);
        yield* cancelDebounce(event.threadId);
        return;
      case "thread.created":
      case "thread.unarchived": {
        const thread = event.payload;
        if (
          thread.deletedAt !== null ||
          thread.archivedAt !== null ||
          !isListedThreadLineage(thread.lineage)
        ) {
          threadStates.delete(event.threadId);
          baselineSignatures.delete(event.threadId);
          yield* cancelDebounce(event.threadId);
          return;
        }
        const states = pullRequestStateMapOf(threadPullRequestsOf(thread));
        if (states.size === 0) {
          threadStates.delete(event.threadId);
          baselineSignatures.delete(event.threadId);
        } else {
          threadStates.set(event.threadId, states);
          baselineSignatures.set(event.threadId, resolvedPullRequestStateSignature(states));
        }
        return;
      }
      case "thread.pull-request-synced": {
        const thread = event.payload;
        if (
          thread.deletedAt !== null ||
          thread.archivedAt !== null ||
          !isListedThreadLineage(thread.lineage)
        ) {
          threadStates.delete(event.threadId);
          baselineSignatures.delete(event.threadId);
          yield* cancelDebounce(event.threadId);
          return;
        }
        const prevSignature = currentSignature(event.threadId);
        const nextStates = pullRequestStateMapOf(threadPullRequestsOf(thread));
        if (nextStates.size === 0) {
          threadStates.delete(event.threadId);
        } else {
          threadStates.set(event.threadId, nextStates);
        }
        const nextSignature = resolvedPullRequestStateSignature(nextStates);
        if (nextSignature !== prevSignature) {
          yield* scheduleReclassify(event.threadId);
        }
        return;
      }
      case "thread.pull-request-link-updated": {
        const states = threadStates.get(event.threadId);
        if (states === undefined) return;
        const prevSignature = resolvedPullRequestStateSignature(states);
        const link = event.payload;
        const key = threadPullRequestKeyOf(link);
        if (link.source === "stack-dismissed") {
          states.delete(key);
          if (states.size === 0) threadStates.delete(event.threadId);
        } else {
          states.set(key, pullRequestLifecycleState(link));
        }
        const nextSignature = resolvedPullRequestStateSignature(states);
        if (nextSignature !== prevSignature) {
          yield* scheduleReclassify(event.threadId);
        }
        return;
      }
      default:
        return;
    }
  });

  const start: ThreadDeliveryStatusPullRequestReactor["Service"]["start"] = Effect.fn(
    "ThreadDeliveryStatusPullRequestReactor.start",
  )(function* () {
    const seededSequence = yield* Effect.gen(function* () {
      // Read the sequence before seeding projections so events committed during or after seeding are never missed.
      const afterSequence = yield* eventSink.latestSequence();
      const threads = yield* projections.getThreadsWithPullRequests();
      for (const thread of threads) {
        if (!isListedThreadLineage(thread.lineage)) continue;
        const states = pullRequestStateMapOf(thread.pullRequests ?? []);
        if (states.size === 0) continue;
        threadStates.set(thread.id, states);
        baselineSignatures.set(thread.id, resolvedPullRequestStateSignature(states));
      }
      return afterSequence;
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Thread delivery status PR reactor seed failed", { cause }).pipe(
              Effect.as(undefined),
            ),
      ),
    );
    const events =
      seededSequence === undefined
        ? orchestrator.streamDomainEvents
        : orchestrator.streamDomainEventsFrom(seededSequence);
    yield* forkParked(
      Stream.runForEach(events, handleEvent).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Thread delivery status PR event stream failed", { cause }),
        ),
      ),
    );
  });

  return ThreadDeliveryStatusPullRequestReactor.of({
    start,
    drain: FiberSet.awaitEmpty(debounceFibers).pipe(Effect.andThen(worker.drain)),
  });
});

export const layer = Layer.effect(ThreadDeliveryStatusPullRequestReactor, make);
