import type { InteractionUpdate } from "@cursor/sdk";
import { assert } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as AdapterContract from "@t3tools/provider-testing/adapterContract";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import { makeCursorAdapter } from "./adapter.ts";
import * as CursorAgentSdk from "./CursorAgentSdk.ts";
import type { CursorQuestionResult } from "./cursorQuestions.ts";
import {
  CURSOR_PLATFORM_LAYER,
  cursorRunResult,
  makeCursorRunner,
  type FakeCursorRunnerOptions,
} from "./fakeCursorRunner.ts";

const makeTestCursorAdapter = Effect.fn("CursorContract.makeAdapter")(function* (
  options: FakeCursorRunnerOptions = {},
) {
  const adapter = yield* makeCursorAdapter({
    instanceId: ProviderInstanceId.make("cursor-contract"),
    environment: { CURSOR_API_KEY: "test-key" },
  }).pipe(Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, makeCursorRunner(options)));
  return { adapter };
});

AdapterContract.suite("CursorAdapter", {
  driver: CursorAgentSdk.CURSOR_PROVIDER,
  defaultModel: "default",
  layer: CURSOR_PLATFORM_LAYER,
  idle: () => makeTestCursorAdapter(),
  basicTurn: () => makeTestCursorAdapter(),
  multiTurn: () => makeTestCursorAdapter(),
  interruptTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const cancelled = yield* Deferred.make<void>();
      const { adapter } = yield* makeTestCursorAdapter({
        onSend: ({ agentId, runId }) =>
          Effect.succeed({
            runId,
            agentId,
            wait: Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Deferred.await(cancelled)),
              Effect.as(cursorRunResult("cancelled", { id: runId })),
            ),
            cancel: Deferred.succeed(cancelled, undefined).pipe(Effect.asVoid),
          }),
      });
      return { adapter, awaitTurnStarted: Deferred.await(started) };
    }),
  runtimeRequest: () =>
    Effect.gen(function* () {
      const received = yield* Deferred.make<CursorQuestionResult>();
      const { adapter } = yield* makeTestCursorAdapter({
        onSend: ({ agentId, runId, input }) =>
          Effect.gen(function* () {
            yield* input.onQuestion!({
              id: "native-call",
              questions: [
                {
                  id: "targets",
                  header: "Targets",
                  question: "Which environments?",
                  multiSelect: true,
                  options: [
                    { label: "Web", description: "Web", value: "web" },
                    { label: "Mobile", description: "Mobile", value: "mobile" },
                  ],
                },
                { id: "notes", header: "Notes", question: "Any notes?", options: [] },
              ],
            });
            return {
              runId,
              agentId,
              answerQuestion: (id, result) =>
                id === "native-call" ? Deferred.succeed(received, result) : Effect.succeed(false),
              wait: Deferred.await(received).pipe(
                Effect.as(cursorRunResult("finished", { id: runId })),
              ),
              cancel: Effect.void,
            };
          }),
      });
      return {
        adapter,
        responseFor: () => ({
          answers: { targets: ["web", "mobile"], notes: "Keep the existing UI." },
        }),
        assertResponse: () =>
          Deferred.await(received).pipe(
            Effect.map((result) =>
              assert.deepEqual(result, {
                success: {
                  answers: [
                    {
                      questionId: "targets",
                      selectedOptionIds: ["web", "mobile"],
                      freeformText: "",
                    },
                    {
                      questionId: "notes",
                      selectedOptionIds: [],
                      freeformText: "Keep the existing UI.",
                    },
                  ],
                },
              }),
            ),
          ),
      };
    }),
  turnFailure: () =>
    makeTestCursorAdapter({
      onSend: ({ agentId, runId }) =>
        Effect.succeed({
          runId,
          agentId,
          wait: Effect.fail(
            new CursorAgentSdk.CursorAgentSdkRunnerError({
              method: "run.wait",
              cause: new Error("Cursor model error"),
            }),
          ),
          cancel: Effect.void,
        }),
    }),
  usageLimitFailure: () =>
    makeTestCursorAdapter({
      onSend: ({ agentId, runId }) => {
        const rateLimitError = Object.assign(new Error("Rate limit exceeded"), {
          name: "RateLimitError",
          status: 429,
          code: "RATE_LIMITED",
        });
        return Effect.succeed({
          runId,
          agentId,
          wait: Effect.fail(
            new CursorAgentSdk.CursorAgentSdkRunnerError({
              method: "run.wait",
              cause: rateLimitError,
            }),
          ),
          cancel: Effect.void,
        });
      },
    }),
  transportCrashMidTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const crashed = yield* Deferred.make<never, CursorAgentSdk.CursorAgentSdkRunnerError>();
      const { adapter } = yield* makeTestCursorAdapter({
        onSend: ({ agentId, runId }) =>
          Effect.succeed({
            runId,
            agentId,
            wait: Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Deferred.await(crashed)),
            ),
            cancel: Effect.void,
          }),
      });
      return {
        adapter,
        awaitTurnStarted: Deferred.await(started),
        triggerCrash: Deferred.fail(
          crashed,
          new CursorAgentSdk.CursorAgentSdkRunnerError({
            method: "worker",
            cause: new Error("Cursor worker exited unexpectedly"),
          }),
        ).pipe(Effect.asVoid),
      };
    }),
  hungOpen: {
    unsupported: "Cursor opens its SDK session lazily inside startTurn rather than openSession",
  },
  steerTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const steered = yield* Deferred.make<string>();
      const { adapter } = yield* makeTestCursorAdapter({
        onSend: ({ emitDelta, agentId, runId }) =>
          Effect.succeed({
            runId,
            agentId,
            wait: Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Deferred.await(steered)),
              Effect.flatMap((text) =>
                emitDelta({
                  type: "text-delta",
                  text: `Steered: ${text}`,
                } as unknown as InteractionUpdate).pipe(
                  Effect.as(cursorRunResult("finished", { id: runId })),
                ),
              ),
            ),
            cancel: Effect.void,
            steer: (text) => Deferred.succeed(steered, text).pipe(Effect.as("complete_delivered")),
          }),
      });
      return { adapter, awaitTurnStarted: Deferred.await(started) };
    }),
});
