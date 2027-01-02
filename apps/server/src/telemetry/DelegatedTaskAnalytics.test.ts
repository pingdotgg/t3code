import { EventId, NodeId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { TelemetryTier } from "@t3tools/contracts/settings";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { makeTestAnalytics } from "../../testkit/AnalyticsFixtures.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as AnalyticsService from "./AnalyticsService.ts";
import * as DelegatedTaskAnalytics from "./DelegatedTaskAnalytics.ts";

const startedAt = DateTime.makeUnsafe(1_700_000_000_000);
const threadId = ThreadId.make("thread-1");

// The duration is the only recorded property that can identify the task, so it carries the index.
const finished = (index: number): OrchestrationV2DomainEvent => ({
  id: EventId.make(`event-${index}`),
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

const setup = Effect.gen(function* () {
  const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
  const attempts = yield* Queue.unbounded<number>();
  const statusAt = (tier: TelemetryTier) => ({ effectiveTier: tier, configuredTier: tier });
  const telemetry = { status: statusAt("minimal"), accepts: true };
  const setTier = (tier: TelemetryTier) => {
    telemetry.status = statusAt(tier);
  };
  const analytics = AnalyticsService.AnalyticsService.of({
    ...makeTestAnalytics((_event, properties) =>
      Queue.offer(attempts, Number(properties?.durationSeconds)).pipe(
        Effect.as(telemetry.status.effectiveTier !== "off" && telemetry.accepts),
      ),
    ),
    status: Effect.sync(() => telemetry.status),
  });
  const orchestrator = {
    getThreadShell: () => Effect.succeed(null),
    streamReactorEvents: () => Stream.fromQueue(events),
  } as unknown as Orchestrator.OrchestratorV2["Service"];
  yield* Layer.build(
    DelegatedTaskAnalytics.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(AnalyticsService.AnalyticsService, analytics),
          Layer.succeed(Orchestrator.OrchestratorV2, orchestrator),
          ProviderRegistry.layerEmpty,
        ),
      ),
    ),
  );
  /** Finish the tasks in order; the last must be new, so its attempt marks the end. */
  const attemptsFor = Effect.fnUntraced(function* (indexes: ReadonlyArray<number>) {
    yield* Queue.offerAll(events, indexes.map(finished));
    const seen: Array<number> = [];
    while (seen.at(-1) !== indexes.at(-1)) seen.push(yield* Queue.take(attempts));
    return seen;
  });
  return { telemetry, setTier, attemptsFor };
});

describe("DelegatedTaskAnalytics", () => {
  it.effect("retries a refused report on the next final update and counts a queued one once", () =>
    Effect.gen(function* () {
      const { telemetry, attemptsFor } = yield* setup;
      telemetry.accepts = false;
      expect(yield* attemptsFor([1])).toEqual([1]);
      telemetry.accepts = true;
      expect(yield* attemptsFor([1, 1, 2])).toEqual([1, 2]);
    }).pipe(Effect.scoped),
  );

  it.effect("never backfills a task that finished while telemetry was Off", () =>
    Effect.gen(function* () {
      const { setTier, attemptsFor } = yield* setup;
      setTier("off");
      yield* attemptsFor([1, 2]);
      setTier("minimal");
      expect(yield* attemptsFor([1, 3])).toEqual([3]);
      // Enough newer tasks to evict task 1 from the bounded memory.
      yield* attemptsFor(Array.from({ length: 2048 }, (_, offset) => offset + 4));
      expect(yield* attemptsFor([1, 3000])).toEqual([3000]);
    }).pipe(Effect.scoped),
  );

  it.effect("drops a refused report when consent changes before its retry", () =>
    Effect.gen(function* () {
      const { telemetry, setTier, attemptsFor } = yield* setup;
      telemetry.accepts = false;
      yield* attemptsFor([1]);
      // No update arrives while telemetry is Off.
      setTier("off");
      setTier("minimal");
      telemetry.accepts = true;
      expect(yield* attemptsFor([1, 2])).toEqual([2]);

      telemetry.accepts = false;
      yield* attemptsFor([3]);
      setTier("full");
      telemetry.accepts = true;
      expect(yield* attemptsFor([3, 4])).toEqual([4]);
    }).pipe(Effect.scoped),
  );
});
