import { assert, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  TextGenerationError,
  ThreadId,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderSessions from "../orchestration-v2/ProviderSessionManager.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "./TextGeneration.ts";
import * as ThreadPrediction from "./ThreadPrediction.ts";

const threadId = ThreadId.make("prediction-thread");
const sourceRunId = RunId.make("prediction-run");
const projectId = ProjectId.make("prediction-project");
const input = { threadId, sourceRunId };
const fallbackInput = { ...input, suggestionFallback: { legacyModelEnabled: false } };
const makeShell = () =>
  ({
    id: threadId,
    projectId,
    providerInstanceId: ProviderInstanceId.make("codex"),
    lineage: { relationshipToParent: null },
    status: "completed",
    latestRunId: sourceRunId,
    activeRunId: null,
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    pendingBackgroundTasks: [],
    hasActionableProposedPlan: false,
    archivedAt: null,
    deletedAt: null,
    worktreePath: "/home/user/app-worktree",
  }) as unknown as OrchestrationV2ThreadShell;

function layer(
  readShell: () => OrchestrationV2ThreadShell,
  generate: TextGeneration.TextGeneration["Service"]["generatePredictedMessage"],
  promptSuggestionPreference: (typeof DEFAULT_SERVER_SETTINGS)["promptSuggestionPreference"] = {
    enabled: true,
    source: "text-generation",
  },
  subscribePromptSuggestion: ProviderSessions.ProviderSessionManagerV2["Service"]["subscribePromptSuggestion"] = () =>
    Stream.empty,
  onSnapshot: () => void = () => {},
) {
  const messages = Array.from({ length: 20 }, (_, index) => ({
    id: MessageId.make(`message-${index}`),
    role: index % 2 === 0 ? "user" : "assistant",
    text: `${index}:` + "x".repeat(4_000),
    streaming: false,
    runId: sourceRunId,
  }));
  return ThreadPrediction.layer.pipe(
    Layer.provide(
      Layer.succeed(ProjectionStore.ProjectionStoreV2, {
        getThreadShell: () => Effect.sync(readShell),
        getRun: () => Effect.undefined,
        getThreadSnapshotWindow: (
          _threadId: ThreadId,
          options: { readonly rowLimit: number; readonly userTurnLimit?: number },
        ) => {
          assert.deepEqual(options, { rowLimit: 32, userTurnLimit: 4 });
          onSnapshot();
          return Effect.succeed({
            projection: { messages } as unknown as OrchestrationV2ThreadProjection,
          });
        },
      } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
    ),
    Layer.provide(
      Layer.succeed(ProviderSessions.ProviderSessionManagerV2, {
        subscribePromptSuggestion,
      } as ProviderSessions.ProviderSessionManagerV2["Service"]),
    ),
    Layer.provide(
      Layer.succeed(ProjectStore.ProjectStoreV2, {
        get: () => Effect.succeedSome({ workspaceRoot: "/home/user/app" }),
      } as unknown as ProjectStore.ProjectStoreV2["Service"]),
    ),
    Layer.provide(ServerSettings.ServerSettingsService.layerTest({ promptSuggestionPreference })),
    Layer.provide(
      Layer.succeed(TextGeneration.TextGeneration, {
        generatePredictedMessage: generate,
      } as unknown as TextGeneration.TextGeneration["Service"]),
    ),
  );
}

it.effect("predicts from thread detail with a body-free shell and reuses concurrent requests", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    let calls = 0;
    const testLayer = layer(makeShell, (request) =>
      Effect.gen(function* () {
        calls++;
        assert.equal(request.cwd, "/home/user/app-worktree");
        assert.equal(request.projectId, projectId);
        assert.equal(request.messages.length, 8);
        assert(request.messages.every((message) => message.text.length <= 3_000));
        assert.deepEqual(
          request.modelSelection,
          DEFAULT_SERVER_SETTINGS.textGenerationModelSelection,
        );
        yield* Deferred.succeed(started, undefined);
        yield* Deferred.await(finish);
        return { text: "Show the focused test results" };
      }),
    );
    yield* Effect.gen(function* () {
      const service = yield* ThreadPrediction.ThreadPrediction;
      const first = yield* service.predict(input).pipe(Effect.forkChild);
      yield* Effect.raceFirst(Deferred.await(started), Fiber.join(first));
      assert.equal(yield* Deferred.isDone(started), true);
      const second = yield* service.predict({ ...input }).pipe(Effect.forkChild);
      yield* Deferred.succeed(finish, undefined);
      assert.deepEqual(yield* Fiber.join(first), {
        sourceRunId,
        text: "Show the focused test results",
      });
      assert.deepEqual(yield* Fiber.join(second), {
        sourceRunId,
        text: "Show the focused test results",
      });
      assert.equal(calls, 1);
    }).pipe(Effect.provide(testLayer));
  }),
);

it.effect("does not generate for an old, active, interrupted, or blocked run", () =>
  Effect.gen(function* () {
    let shell = makeShell();
    let calls = 0;
    const testLayer = layer(
      () => shell,
      () =>
        Effect.sync(() => {
          calls++;
          return { text: "wrong" };
        }),
    );
    yield* Effect.gen(function* () {
      const service = yield* ThreadPrediction.ThreadPrediction;
      for (const patch of [
        { latestRunId: RunId.make("new-run") },
        { activeRunId: sourceRunId },
        { status: "interrupted" as const },
        { status: "running" as const },
        { hasActionableProposedPlan: true },
      ]) {
        shell = { ...makeShell(), ...patch };
        assert.deepEqual(yield* service.predict(input), { sourceRunId, text: null });
      }
      assert.equal(calls, 0);
    }).pipe(Effect.provide(testLayer));
  }),
);

it.effect("drops generated text when a newer run starts while the model is working", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    let shell = makeShell();
    yield* Effect.gen(function* () {
      const service = yield* ThreadPrediction.ThreadPrediction;
      const pending = yield* service.predict(input).pipe(Effect.forkChild);
      yield* Effect.raceFirst(Deferred.await(started), Fiber.join(pending));
      assert.equal(yield* Deferred.isDone(started), true);
      shell = { ...shell, latestRunId: RunId.make("new-run"), activeRunId: RunId.make("new-run") };
      yield* Deferred.succeed(finish, undefined);
      assert.deepEqual(yield* Fiber.join(pending), { sourceRunId, text: null });
    }).pipe(
      Effect.provide(
        layer(
          () => shell,
          () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(finish);
              return { text: "stale" };
            }),
        ),
      ),
    );
  }),
);

it.effect.each([
  { enabled: false, source: "text-generation", expected: null },
  { enabled: true, source: "native", expected: null },
  { enabled: true, source: "text-generation", expected: "next" },
] as const)("honors enabled $enabled and source $source", ({ enabled, source, expected }) =>
  Effect.gen(function* () {
    let calls = 0;
    const testLayer = layer(
      makeShell,
      () =>
        Effect.sync(() => {
          calls++;
          return { text: "next" };
        }),
      { enabled, source },
    );
    yield* Effect.gen(function* () {
      const service = yield* ThreadPrediction.ThreadPrediction;
      assert.deepEqual(yield* service.predict(input), { sourceRunId, text: expected });
      assert.equal(calls, expected === null ? 0 : 1);
    }).pipe(Effect.provide(testLayer));
  }),
);

it.effect.each([
  { priority: "native", model: "unused", expected: "native", calls: 0 },
  { priority: "text-generation", model: "model", expected: "model", calls: 1 },
  { priority: "text-generation", model: null, expected: "native", calls: 1 },
  { priority: "text-generation", model: "error", expected: "native", calls: 1 },
] as const)("tries $priority first and uses the other source if needed", (test) =>
  Effect.gen(function* () {
    let calls = 0;
    yield* Effect.gen(function* () {
      const service = yield* ThreadPrediction.ThreadPrediction;
      assert.deepEqual(yield* service.predict(fallbackInput), {
        sourceRunId,
        text: test.expected,
      });
      assert.equal(calls, test.calls);
    }).pipe(
      Effect.provide(
        layer(
          makeShell,
          () =>
            Effect.suspend(() => {
              calls++;
              return test.model === "error"
                ? Effect.fail(
                    new TextGenerationError({ operation: "predict", detail: "unavailable" }),
                  )
                : Effect.succeed({ text: test.model });
            }),
          { enabled: true, source: test.priority },
          () => Stream.succeed({ runId: sourceRunId, text: "native" }),
        ),
      ),
    );
  }),
);

it.effect("falls back to the model after the native wait expires for the current run", () =>
  Effect.gen(function* () {
    let modelCalls = 0;
    const subscribed = yield* Deferred.make<void>();
    const testLayer = layer(
      makeShell,
      () =>
        Effect.sync(() => {
          modelCalls++;
          return { text: "model" };
        }),
      { enabled: true, source: "native" },
      () =>
        Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
          Stream.flatMap(() =>
            Stream.concat(
              Stream.succeed({ runId: RunId.make("previous-run"), text: "stale" }),
              Stream.never,
            ),
          ),
        ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ThreadPrediction.ThreadPrediction;
      const pending = yield* service.predict(fallbackInput).pipe(Effect.forkChild);
      yield* Effect.raceFirst(Deferred.await(subscribed), Fiber.join(pending));
      assert.isTrue(yield* Deferred.isDone(subscribed));
      assert.equal(modelCalls, 0);
      yield* TestClock.adjust("4 seconds");
      assert.deepEqual(yield* Fiber.join(pending), { sourceRunId, text: "model" });
      assert.equal(modelCalls, 1);
    }).pipe(Effect.provide(testLayer));
  }),
);

it.effect("reuses a prediction within its short cache window and refreshes it afterwards", () =>
  Effect.gen(function* () {
    let generations = 0;
    let snapshots = 0;
    const testLayer = layer(
      makeShell,
      () =>
        Effect.sync(() => {
          generations++;
          return { text: "next" };
        }),
      { enabled: true, source: "text-generation" },
      () => Stream.empty,
      () => {
        snapshots++;
      },
    );
    yield* Effect.gen(function* () {
      const service = yield* ThreadPrediction.ThreadPrediction;
      assert.deepEqual(yield* service.predict(input), { sourceRunId, text: "next" });
      assert.deepEqual(yield* service.predict({ ...input }), { sourceRunId, text: "next" });
      assert.equal(generations, 1);
      assert.equal(snapshots, 1);
      yield* TestClock.adjust("31 seconds");
      assert.deepEqual(yield* service.predict({ ...input }), { sourceRunId, text: "next" });
      assert.equal(generations, 2);
      assert.equal(snapshots, 2);
    }).pipe(Effect.provide(testLayer));
  }),
);

it.effect("returns an empty prediction when model generation times out", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const testLayer = layer(makeShell, () =>
      Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
    );
    yield* Effect.gen(function* () {
      const service = yield* ThreadPrediction.ThreadPrediction;
      const pending = yield* service
        .predict(input)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(started);
      yield* TestClock.adjust("4 seconds");
      assert.deepEqual(yield* Fiber.join(pending), { sourceRunId, text: null });
    }).pipe(Effect.provide(testLayer));
  }),
);

it.effect("accepts a late native suggestion and interrupts the pending fallback", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const stopped = yield* Deferred.make<void>();
    const testLayer = layer(
      makeShell,
      () => Effect.never.pipe(Effect.onInterrupt(() => Deferred.succeed(stopped, undefined))),
      { enabled: true, source: "native" },
      () =>
        Stream.fromEffect(
          Effect.gen(function* () {
            yield* Deferred.succeed(started, undefined);
            yield* Effect.sleep("7 seconds");
            return { runId: sourceRunId, text: "late" };
          }),
        ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ThreadPrediction.ThreadPrediction;
      const pending = yield* Effect.forkChild(service.predict(fallbackInput));
      yield* Deferred.await(started);
      yield* TestClock.adjust("7 seconds");
      assert.deepEqual(yield* Fiber.join(pending), { sourceRunId, text: "late" });
      assert.isTrue(yield* Deferred.isDone(stopped));
    }).pipe(Effect.provide(testLayer));
  }),
);

it.effect("bounds the whole prediction with a hard timeout across fallback sources", () =>
  Effect.gen(function* () {
    const nativeStarted = yield* Deferred.make<void>();
    const modelStarted = yield* Deferred.make<void>();
    let calls = 0;
    const testLayer = layer(
      makeShell,
      () => {
        calls++;
        return Deferred.succeed(modelStarted, undefined).pipe(Effect.andThen(Effect.never));
      },
      { enabled: true, source: "native" },
      () =>
        Stream.fromEffect(Deferred.succeed(nativeStarted, undefined)).pipe(
          Stream.flatMap(() => Stream.never),
        ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ThreadPrediction.ThreadPrediction;
      const pending = yield* service
        .predict(fallbackInput)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(nativeStarted);
      assert.equal(calls, 0);
      yield* TestClock.adjust("12 seconds");
      assert.isTrue(yield* Deferred.isDone(modelStarted));
      assert.deepEqual(yield* Fiber.join(pending), { sourceRunId, text: null });
    }).pipe(Effect.provide(testLayer));
  }),
);

it.effect(
  "completes a 2s fallback model call within the 5s hard timeout when native is silent",
  () =>
    Effect.gen(function* () {
      const nativeStarted = yield* Deferred.make<void>();
      const testLayer = layer(
        makeShell,
        () => Effect.sleep("2 seconds").pipe(Effect.as({ text: "Run the checks" })),
        { enabled: true, source: "native" },
        () =>
          Stream.fromEffect(Deferred.succeed(nativeStarted, undefined)).pipe(
            Stream.flatMap(() => Stream.never),
          ),
      );
      yield* Effect.gen(function* () {
        const service = yield* ThreadPrediction.ThreadPrediction;
        const pending = yield* service
          .predict(fallbackInput)
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(nativeStarted);
        yield* TestClock.adjust("3600 millis");
        assert.deepEqual(yield* Fiber.join(pending), {
          sourceRunId,
          text: "Run the checks",
        });
      }).pipe(Effect.provide(testLayer));
    }),
);
