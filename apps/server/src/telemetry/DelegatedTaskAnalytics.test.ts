import { EventId, NodeId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as AnalyticsService from "./AnalyticsService.ts";
import { makeTestAnalytics } from "../../testkit/AnalyticsFixtures.ts";
import { layer } from "./DelegatedTaskAnalytics.ts";

const startedAt = DateTime.makeUnsafe(1_700_000_000_000);
const threadId = ThreadId.make("thread-1");
const SENTINEL = 1_000_000;

// The task's index travels as its duration, the one property that names it in the record.
const finished = (index: number, emission: number): OrchestrationV2DomainEvent => ({
  id: EventId.make(`event-${index}-${emission}`),
  type: "subagent.updated",
  threadId,
  occurredAt: startedAt,
  payload: {
    id: NodeId.make(`task-${index}`),
    threadId,
    runId: null,
    parentNodeId: NodeId.make("node:root"),
    origin: "app_owned",
    createdBy: "agent",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerThreadId: null,
    childThreadId: null,
    nativeTaskRef: null,
    prompt: "Audit repo",
    title: null,
    model: null,
    status: "completed",
    result: "done",
    startedAt,
    completedAt: DateTime.addDuration(startedAt, `${index} seconds`),
    updatedAt: startedAt,
  },
});

describe("delegated task reporting", () => {
  it.effect("reports a refused task on its next final update and forgets the oldest tasks", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const recorded = yield* Queue.unbounded<number>();
      // The first record of task 0 is refused, as when the tier drops mid-record.
      let refuse = true;
      const analytics = makeTestAnalytics((_event, properties) =>
        Effect.gen(function* () {
          const index = Number(properties?.durationSeconds);
          yield* Queue.offer(recorded, index);
          if (index === 0 && refuse) {
            refuse = false;
            return false;
          }
          return true;
        }),
      );
      const orchestrator = {
        getThreadShell: () => Effect.succeed(null),
        streamReactorEvents: () => Stream.fromQueue(events),
      } as unknown as Orchestrator.OrchestratorV2["Service"];
      yield* Layer.build(
        layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(AnalyticsService.AnalyticsService, analytics),
              Layer.succeed(Orchestrator.OrchestratorV2, orchestrator),
              ProviderRegistry.layerEmpty,
            ),
          ),
        ),
      );
      const drain = Effect.gen(function* () {
        const seen: Array<number> = [];
        while (true) {
          const index = yield* Queue.take(recorded);
          if (index === SENTINEL) return seen;
          seen.push(index);
        }
      });

      // Refused once, so the same final status is reported again; a kept report counts once.
      yield* Queue.offerAll(events, [finished(0, 1), finished(0, 2), finished(0, 3)]);
      yield* Queue.offer(events, finished(SENTINEL, 1));
      expect(yield* drain).toEqual([0, 0]);

      // 2,048 more tasks push task 0 out of memory, so its next final update reports again,
      // while the newest task is still remembered.
      yield* Queue.offerAll(
        events,
        Array.from({ length: 2048 }, (_, offset) => finished(offset + 1, 1)),
      );
      yield* Queue.offerAll(events, [finished(2048, 2), finished(0, 4), finished(SENTINEL, 2)]);
      const later = yield* drain;
      expect(later).toHaveLength(2049);
      expect(later.at(-1)).toBe(0);
    }).pipe(Effect.scoped),
  );

  it.effect("does not report a task refused while telemetry was Off once it is turned on", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const recorded = yield* Queue.unbounded<number>();
      let off = true;
      const analytics = {
        ...makeTestAnalytics((_event, properties) =>
          Effect.gen(function* () {
            yield* Queue.offer(recorded, Number(properties?.durationSeconds));
            return !off;
          }),
        ),
        status: Effect.sync(() => ({
          effectiveTier: off ? ("off" as const) : ("minimal" as const),
          configuredTier: off ? ("off" as const) : ("minimal" as const),
        })),
      };
      const orchestrator = {
        getThreadShell: () => Effect.succeed(null),
        streamReactorEvents: () => Stream.fromQueue(events),
      } as unknown as Orchestrator.OrchestratorV2["Service"];
      yield* Layer.build(
        layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(AnalyticsService.AnalyticsService, analytics),
              Layer.succeed(Orchestrator.OrchestratorV2, orchestrator),
              ProviderRegistry.layerEmpty,
            ),
          ),
        ),
      );
      // Each drain needs its own sentinel: one refused while Off is remembered like any task.
      const drain = (sentinel: number) =>
        Effect.gen(function* () {
          const seen: Array<number> = [];
          while (true) {
            const index = yield* Queue.take(recorded);
            if (index === sentinel) return seen;
            seen.push(index);
          }
        });

      yield* Queue.offerAll(events, [finished(7, 1), finished(SENTINEL, 1)]);
      expect(yield* drain(SENTINEL)).toEqual([7]);
      off = false;
      yield* Queue.offerAll(events, [finished(7, 2), finished(SENTINEL + 1, 1)]);
      expect(yield* drain(SENTINEL + 1)).toEqual([]);
    }).pipe(Effect.scoped),
  );
});
