import { assert, it } from "@effect/vitest";
import { ThreadId, type OrchestrationV2StoredEvent } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as OrchestratorShell from "./OrchestratorShell.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const runtime = vi.hoisted(() => ({
  builds: 0,
  recovered: 0,
  cursor: undefined as number | undefined,
  onBuild: undefined as Effect.Effect<void> | undefined,
}));
vi.mock("./runtimeExecutionLayer.ts", async () => {
  const Effect = await import("effect/Effect");
  const Layer = await import("effect/Layer");
  const Orchestrator = await import("./Orchestrator.ts");
  const { ReactionReplayStart } = await import("./OrchestratorShell.ts");
  return {
    layerOrchestratorProvided: Layer.effectContext(
      Effect.gen(function* () {
        runtime.builds++;
        runtime.cursor = yield* ReactionReplayStart;
        if (runtime.onBuild !== undefined) yield* runtime.onBuild;
        return yield* Layer.build(
          Layer.mock(Orchestrator.OrchestratorV2)({
            recoverDelegatedTasks: Effect.sync(() => {
              runtime.recovered++;
            }),
            resumeQueuedRuns: Effect.succeed(1),
          }),
        );
      }),
    ),
  };
});

const makeShell = Effect.fn("OrchestratorShellTest.makeShell")(function* (candidate = false) {
  runtime.builds = 0;
  runtime.recovered = 0;
  runtime.cursor = undefined;
  runtime.onBuild = undefined;
  const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
  // The mocked execution layer needs only the three eager read services.
  // @effect-diagnostics-next-line unsafeEffectTypeAssertion:off -- The execution module is mocked above.
  const shell = OrchestratorShell.layer as Layer.Layer<
    Orchestrator.OrchestratorV2,
    never,
    ProjectionStore.ProjectionStoreV2 | EventSink.EventSinkV2 | EffectOutbox.EffectOutboxV2
  >;
  const context = yield* Layer.build(
    shell.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            countThreads: () => Effect.succeed(7),
            getRecoveryThreadIds: (kind) =>
              Effect.succeed(
                candidate && kind === "delegated-completions" ? [ThreadId.make("child")] : [],
              ),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            latestSequence: () => Effect.succeed(42),
            stream: () => Stream.fromQueue(events),
          }),
          Layer.mock(EffectOutbox.EffectOutboxV2)({}),
        ),
      ),
    ),
  );
  return { shell: Context.get(context, Orchestrator.OrchestratorV2), events };
});

it.effect("keeps projection reads and empty recovery independent of the processor", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { shell } = yield* makeShell();
      assert.strictEqual(yield* shell.countThreads(), 7);
      yield* shell.recoverDelegatedTasks;
      assert.strictEqual(yield* shell.resumeQueuedRuns, 0);
      assert.strictEqual(runtime.builds, 0);
    }),
  ),
);

it.effect("finishes delegated recovery when candidate discovery finds work", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { shell } = yield* makeShell(true);
      yield* shell.recoverDelegatedTasks;
      assert.strictEqual(runtime.builds, 1);
      assert.strictEqual(runtime.recovered, 1);
      assert.strictEqual(runtime.cursor, 42);
    }),
  ),
);

it.effect(
  "starts background reactions without a command and preserves the eager replay cursor",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { events } = yield* makeShell();
        const initialized = yield* Deferred.make<void>();
        runtime.onBuild = Deferred.succeed(initialized, undefined).pipe(Effect.asVoid);
        yield* Queue.offer(events, {
          event: { type: "run.updated", payload: { status: "completed" } },
        } as OrchestrationV2StoredEvent);
        yield* Deferred.await(initialized);
        assert.strictEqual(runtime.builds, 1);
        assert.strictEqual(runtime.cursor, 42);
      }),
    ),
);
