import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { TestClock } from "effect/testing";
import { codexRpcError } from "./CodexFakeClient.testkit.ts";
import {
  CODEX_TEST_MODEL_SELECTION,
  CODEX_TEST_RUNTIME_POLICY,
  deriveCodexTurnId,
  layerAdapterTest,
  openCodexHarness,
} from "./CodexAdapterV2.harness.testkit.ts";

describe("CodexAdapterV2 retries", () => {
  it.effect("waits for native start before interrupting an acknowledged queued turn", () =>
    Effect.gen(function* () {
      let interruptSent = false;
      let interruptReleased = false;
      const { harness, thread, controller, hasPendingBackgroundWork } = yield* openCodexHarness({
        scenario: "early-stop-await-native-start",
        client: {
          onRequest: (method, params, ctrl, fallback) => {
            if (method === "thread/goal/set") return Effect.never;
            if (method === "turn/start") {
              const threadId = (params as { readonly threadId: string }).threadId;
              return ctrl
                .schedule(
                  Effect.sleep("70 seconds").pipe(
                    Effect.andThen(ctrl.emitTurnStarted({ threadId, turnId: "early-stop-turn" })),
                  ),
                )
                .pipe(
                  Effect.as({
                    turn: {
                      id: "early-stop-turn",
                      items: [],
                      itemsView: "notLoaded",
                      status: "inProgress",
                      error: null,
                      startedAt: null,
                      completedAt: null,
                      durationMs: null,
                    },
                  }),
                );
            }
            if (method === "turn/interrupt") {
              interruptSent = true;
              const { threadId, turnId } = params as {
                readonly threadId: string;
                readonly turnId: string;
              };
              return ctrl
                .schedule(
                  Effect.delay(
                    ctrl.completeTurn({ threadId, turnId, status: "interrupted" }),
                    "15 seconds",
                  ),
                )
                .pipe(
                  Effect.andThen(Effect.never),
                  Effect.ensuring(
                    Effect.sync(() => {
                      interruptReleased = true;
                    }),
                  ),
                );
            }
            return fallback();
          },
        },
      });
      const turn = yield* thread.startTurn("Run a command.");
      const providerTurnId = yield* deriveCodexTurnId("early-stop-turn");
      yield* controller.emitGoalUpdated({
        threadId: thread.currentProviderThread().nativeThreadRef!.nativeId!,
        status: "active",
      });
      yield* harness.awaitEventOf(
        "provider_thread.updated",
        (event) => event.providerThread.goal?.status === "active",
      );
      const interrupt = yield* turn
        .interrupt({ providerTurnId })
        .pipe(Effect.flip, Effect.forkScoped);
      yield* TestClock.adjust("10 seconds");
      assert.isEmpty(harness.terminals());
      assert.isFalse(interruptSent, "Stop must not reach Codex before native turn/started");
      assert.equal((yield* Fiber.join(interrupt))._tag, "ProviderAdapterInterruptTimeoutError");
      assert.isTrue(controller.requests().some((r) => r.method === "thread/goal/set"));
      yield* TestClock.adjust(59_999);
      assert.isFalse(interruptSent);
      yield* TestClock.adjust(1);
      assert.isTrue(interruptSent);
      yield* TestClock.adjust("10 seconds");
      assert.isTrue(interruptReleased);
      assert.isEmpty(harness.terminals());
      yield* TestClock.adjust("5 seconds");
      assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
      assert.isFalse(yield* hasPendingBackgroundWork);
    }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  const capacityError = {
    message: "Selected model is at capacity. Please try a different model.",
    codexErrorInfo: "serverOverloaded",
  };
  const lateInterruptError = {
    message:
      '{"type":"error","status":400,"error":{"message":"no active upstream websocket for response.interrupt","type":"invalid_request_error"}}',
    codexErrorInfo: "other",
  };

  it.effect.each([
    { mode: "recover", maxRetries: 1, outcome: "completed" },
    { mode: "exhaust", maxRetries: 5, outcome: "failed" },
    { mode: "late-interrupt", maxRetries: 1, outcome: "completed" },
    { mode: "unrecorded-prompt", maxRetries: 0, outcome: "failed" },
    { mode: "no-progress", maxRetries: 1, outcome: "failed" },
    { mode: "new-progress", maxRetries: 2, outcome: "completed" },
    { mode: "reasoning-only", maxRetries: 2, outcome: "completed" },
    { mode: "stop-preparing", maxRetries: 2, outcome: "interrupted" },
    { mode: "stop-starting", maxRetries: 2, outcome: "interrupted" },
    { mode: "stop-rejected", maxRetries: 2, outcome: "interrupted" },
    { mode: "stop-unloaded", maxRetries: 2, outcome: "interrupted" },
    { mode: "capacity-then-late", maxRetries: 2, outcome: "completed" },
    { mode: "goal-progress", maxRetries: 2, outcome: "completed" },
    { mode: "first-in-goal", maxRetries: 2, outcome: "completed" },
    { mode: "progress-before-goal", maxRetries: 2, outcome: "completed" },
    { mode: "progress-at-limit", maxRetries: 2, outcome: "failed" },
  ] as const)(
    "retries capacity and late-interrupt failures ($mode)",
    ({ mode, maxRetries, outcome }) =>
      Effect.gen(function* () {
        let attempts = 0;
        const err = mode === "recover" || mode === "exhaust" ? capacityError : lateInterruptError;
        const progress =
          err === lateInterruptError && maxRetries === 2 && mode !== "capacity-then-late";
        const preparing = yield* Deferred.make<void>();
        const { harness, thread, controller } = yield* openCodexHarness({
          scenario: `retry-${mode}`,
          client: {
            onRequest: (method, params, ctrl, fallback) => {
              if (mode === "stop-starting" && method === "turn/interrupt") {
                const { threadId, turnId } = params as {
                  readonly threadId: string;
                  readonly turnId: string;
                };
                if (threadId !== "retry-child") {
                  return ctrl
                    .schedule(
                      Effect.delay(
                        ctrl.completeTurn({ threadId, turnId, status: "interrupted" }),
                        "1 second",
                      ),
                    )
                    .pipe(
                      Effect.andThen(Effect.fail(codexRpcError(method, -32_000, "Stop failed"))),
                    );
                }
              }
              if (mode === "stop-unloaded" && attempts === 2 && method === "turn/start") {
                attempts++;
                return Deferred.succeed(preparing, undefined).pipe(Effect.andThen(Effect.never));
              }
              if (mode === "stop-rejected" && attempts === 2 && method === "turn/start") {
                return Deferred.succeed(preparing, undefined).pipe(
                  Effect.andThen(Effect.sleep("1 second")),
                  Effect.andThen(Effect.fail(codexRpcError(method, -32603, "Start failed"))),
                );
              }
              if (
                attempts === 2 &&
                ((mode === "stop-preparing" && method === "config/read") ||
                  (mode === "stop-starting" && method === "turn/start"))
              ) {
                return Deferred.succeed(preparing, undefined).pipe(
                  Effect.andThen(Effect.delay(fallback(), "70 seconds")),
                );
              }
              return fallback();
            },
            onTurnInterrupt: ({ threadId, turnId, controller }) =>
              controller.completeTurn({ threadId, turnId, status: "interrupted" }),
            onTurnStart: ({ threadId, turnId, controller }) =>
              Effect.gen(function* () {
                const index = attempts++;
                if (mode === "stop-starting" && index === 2) return;
                if (mode === "unrecorded-prompt") {
                  yield* controller.emitAgentText({ threadId, turnId, text: "Progress" });
                } else if (err === lateInterruptError && index === 0) {
                  yield* controller.emitItem({
                    phase: "completed",
                    threadId,
                    turnId,
                    item: {
                      type: "userMessage",
                      id: turnId,
                      content: [{ type: "text", text: "Continue.", text_elements: [] }],
                    },
                  });
                }
                const beforeGoal = mode === "progress-before-goal" && index === 1;
                if (mode === "stop-starting" && index === 1) {
                  yield* controller.emitSubagentStarted({
                    parentThreadId: threadId,
                    parentTurnId: turnId,
                    childThreadId: "retry-child",
                    childTurnId: "retry-child-turn",
                  });
                  yield* controller.emitCommand({
                    threadId: "retry-child",
                    turnId: "retry-child-turn",
                    id: "retry-child-cmd",
                    command: "sleep 30",
                    processId: "57682",
                    status: "inProgress",
                  });
                }
                if (mode === "no-progress" && index === 1) {
                  yield* controller.emitAgentText({ threadId, turnId, text: "" });
                  yield* controller.emitNotification("item/plan/delta", {
                    threadId,
                    turnId,
                    itemId: "empty-plan",
                    delta: "",
                  });
                }
                if (beforeGoal || (mode === "no-progress" && index === 0)) {
                  yield* controller.emitAgentText({ threadId, turnId, text: "Progress" });
                }
                if (
                  beforeGoal ||
                  (mode === "goal-progress" && index === 1) ||
                  (mode === "first-in-goal" && index === 0)
                ) {
                  yield* controller.emitGoalUpdated({ threadId, turnId, status: "active" });
                  yield* controller.completeTurn({ threadId, turnId, status: "completed" });
                  turnId = "goal-follow-up";
                  yield* controller.emitTurnStarted({ threadId, turnId });
                  yield* controller.emitGoalUpdated({ threadId, turnId, status: "complete" });
                }
                if (mode === "first-in-goal" && index === 0) {
                  yield* controller.emitAgentText({ threadId, turnId, text: "Progress" });
                }
                if (index === 1 && (mode === "reasoning-only" || mode === "no-progress")) {
                  yield* controller.emitItem({
                    phase: "completed",
                    threadId,
                    turnId,
                    item: {
                      type: "reasoning",
                      id: "completion-only",
                      summary: [mode === "reasoning-only" ? "Progress" : ""],
                      content: [],
                    },
                  });
                } else if (progress && index > 0 && !beforeGoal) {
                  for (const status of ["inProgress", "completed"] as const) {
                    yield* controller.emitCommand({
                      threadId,
                      turnId,
                      id: `cmd-${index}`,
                      command: `echo ${index}`,
                      status,
                    });
                  }
                }
                if (index < maxRetries || outcome === "failed") {
                  const error = mode === "capacity-then-late" && index === 0 ? capacityError : err;
                  yield* controller.emitError({
                    threadId,
                    turnId,
                    willRetry: false,
                    message: error.message,
                    codexErrorInfo: error.codexErrorInfo,
                  });
                  yield* controller.completeTurn({
                    threadId,
                    turnId,
                    status: "failed",
                    error,
                  });
                  return;
                }
                yield* controller.completeTurn({ threadId, turnId, status: "completed" });
              }),
          },
        });
        const turn = yield* thread.startTurn("Continue.");
        for (let attempt = 1; attempt <= maxRetries; attempt++) {
          yield* harness
            .awaitEventOf(
              "turn_item.updated",
              (event) =>
                event.turnItem.type === "error" &&
                event.turnItem.status === "running" &&
                (mode === "capacity-then-late" && attempt === 2
                  ? event.turnItem.retry?.maxAttempts === 2
                  : event.turnItem.retry?.attempt === attempt),
            )
            .pipe(Effect.raceFirst(turn.awaitTerminal()));
          assert.isEmpty(harness.terminals());
          yield* TestClock.adjust(
            mode === "capacity-then-late" ? 2_000 : Math.min(2_000 * 2 ** (attempt - 1), 30_000),
          );
        }
        if (mode === "no-progress") yield* TestClock.adjust("4 seconds");
        if (outcome === "interrupted") {
          yield* Deferred.await(preparing);
          const stop = yield* turn.interrupt().pipe(Effect.result, Effect.forkScoped);
          yield* TestClock.adjust("10 seconds");
          if (mode === "stop-unloaded") {
            yield* harness.session.unloadThread!({
              providerThread: thread.currentProviderThread(),
            });
            yield* harness.session.resumeThread({
              providerThread: thread.currentProviderThread(),
              threadId: harness.defaultThreadId,
              modelSelection: CODEX_TEST_MODEL_SELECTION,
              runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
            });
            const next = yield* thread.startTurn("Next.");
            assert.equal((yield* next.awaitTerminal()).status, "completed");
            assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
            return;
          }
          if (mode === "stop-starting") {
            assert.deepEqual(
              controller
                .requests()
                .filter((r) => r.method === "turn/interrupt")
                .map((r) => r.params),
              [{ threadId: "retry-child", turnId: "retry-child-turn" }],
            );
            assert.isTrue(
              controller
                .requests()
                .some((r) => r.method === "thread/backgroundTerminals/terminate"),
            );
          }
          yield* TestClock.adjust("60 seconds");
          const result = yield* Fiber.join(stop);
          if (mode === "stop-starting") {
            assert.equal(
              result._tag === "Failure" && result.failure._tag,
              "ProviderAdapterInterruptTimeoutError",
            );
            assert.lengthOf(
              controller.requests().filter((r) => r.method === "turn/interrupt"),
              2,
            );
            assert.isEmpty(harness.terminals());
            yield* TestClock.adjust("1 second");
          } else {
            assert.equal(result._tag, "Success");
          }
        }
        const terminal = yield* turn.awaitTerminal();
        assert.equal(terminal.status, outcome);
        assert.lengthOf(harness.terminals(), 1);
        const starts = controller.requests().filter((r) => r.method === "turn/start");
        assert.lengthOf(starts, mode === "stop-preparing" ? 2 : 1 + maxRetries);
        for (const start of starts.slice(1)) {
          assert.deepEqual((start.params as { readonly input: unknown }).input, []);
        }
        const retryItems = harness.turnItems().filter((item) => item.type === "error");
        if (progress) {
          assert.deepEqual(
            retryItems.map((item) => [item.retry?.attempt, item.retry?.maxAttempts, item.status]),
            [
              [1, 2, "completed"],
              [2, 2, outcome === "interrupted" ? "interrupted" : "completed"],
            ],
          );
          assert.lengthOf(
            harness
              .turnItems()
              .filter((item) => item.type === "command_execution" && item.status === "completed"),
            mode === "progress-before-goal" ||
              mode === "reasoning-only" ||
              outcome === "interrupted"
              ? 1
              : 2,
          );
        } else {
          assert.lengthOf(retryItems, maxRetries === 0 ? 0 : 1);
        }
      }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  it.effect("stops native children while a retry that will fail is still starting", () =>
    Effect.gen(function* () {
      const starting = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const childStopped = yield* Deferred.make<void>();
      let starts = 0;
      const { harness, thread, controller } = yield* openCodexHarness({
        scenario: "retry-start-fails-stop-child",
        client: {
          onRequest: (method, _params, _controller, fallback) =>
            method === "turn/start" && ++starts === 2
              ? Deferred.succeed(starting, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.andThen(Effect.fail(codexRpcError(method, -32603, "Start failed"))),
                )
              : fallback(),
          onTurnInterrupt: ({ threadId, turnId, controller }) =>
            controller
              .completeTurn({ threadId, turnId, status: "interrupted" })
              .pipe(Effect.andThen(Deferred.succeed(childStopped, undefined)), Effect.asVoid),
          onTurnStart: ({ threadId, turnId, controller }) =>
            controller
              .emitSubagentStarted({
                parentThreadId: threadId,
                parentTurnId: turnId,
                childThreadId: "retry-child",
                childTurnId: "retry-child-turn",
              })
              .pipe(
                Effect.andThen(
                  controller.completeTurn({
                    threadId,
                    turnId,
                    status: "failed",
                    error: capacityError,
                  }),
                ),
              ),
        },
      });
      const turn = yield* thread.startTurn("Spawn a worker.");
      yield* harness.awaitEventOf(
        "turn_item.updated",
        (event) => event.turnItem.type === "error" && event.turnItem.status === "running",
      );
      yield* TestClock.adjust("2 seconds");
      yield* Deferred.await(starting);
      const stopping = yield* turn.interrupt().pipe(Effect.forkScoped);
      yield* Deferred.await(childStopped);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(stopping);
      assert.deepEqual(
        controller
          .requests()
          .filter((request) => request.method === "turn/interrupt")
          .map((request) => request.params),
        [{ threadId: "retry-child", turnId: "retry-child-turn" }],
      );
      yield* harness.awaitEventOf(
        "subagent.updated",
        (event) => event.subagent.status === "interrupted",
      );
      assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
    }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );
});
