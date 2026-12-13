import type { InteractionUpdate, RunResult } from "@cursor/sdk";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as AdapterContract from "@t3tools/provider-testing/adapterContract";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as CursorAgentSdk from "./CursorAgentSdk.ts";
import { makeCursorAdapterV2 } from "./adapter.ts";

interface CursorContractFakeOptions {
  readonly onSend?: (ctx: {
    readonly message: CursorAgentSdk.CursorAgentSdkSendInput<never>["message"];
    readonly emitDelta: (update: InteractionUpdate) => Effect.Effect<void>;
    readonly agentId: string;
    readonly runId: string;
  }) => Effect.Effect<CursorAgentSdk.CursorAgentSdkRun, CursorAgentSdk.CursorAgentSdkRunnerError>;
}

const makeCursorResult = (status: "finished" | "cancelled" = "finished"): RunResult =>
  ({ status }) as RunResult;

const cursorRunnerError = (method: string, cause: unknown) =>
  new CursorAgentSdk.CursorAgentSdkRunnerError({ method, cause });

const cursorPlatformLayer = Layer.mergeAll(
  Layer.succeed(HostProcess.Platform, "linux"),
  ProviderContinuationRequests.layer,
);

const makeTestCursorAdapter = (options: CursorContractFakeOptions = {}) =>
  Effect.gen(function* () {
    let runCounter = 0;
    let agentCounter = 0;

    const runner = CursorAgentSdk.CursorAgentSdkRunner.of({
      open: (openInput) =>
        Effect.sync((): CursorAgentSdk.CursorAgentSdkSession => {
          const agentId = openInput.agentId ?? `cursor-agent-${++agentCounter}`;
          return {
            agentId,
            send: Effect.fn("CursorContractFake.send")(function* (sendInput) {
              const runId = `cursor-run-${++runCounter}`;
              const emitDelta = (update: InteractionUpdate) =>
                sendInput.onDelta === undefined
                  ? Effect.void
                  : sendInput.onDelta(update).pipe(Effect.ignore);
              if (options.onSend !== undefined) {
                return yield* options.onSend({
                  message: sendInput.message,
                  emitDelta,
                  agentId,
                  runId,
                });
              }
              const promptText =
                typeof sendInput.message === "string" ? sendInput.message : "prompt";
              const reply = `Reply to: ${promptText}`;
              yield* emitDelta({
                type: "text-delta",
                text: reply,
              } as unknown as InteractionUpdate);
              return {
                runId,
                agentId,
                wait: Effect.succeed(makeCursorResult("finished")),
                cancel: Effect.void,
                steer: () => Effect.succeed("complete_delivered"),
              };
            }),
            listMessages: Effect.succeed([]),
            close: Effect.void,
          };
        }),
      assertComplete: Effect.void,
    });

    const adapter = yield* makeCursorAdapterV2({
      instanceId: ProviderInstanceId.make("cursor-contract"),
      environment: { CURSOR_API_KEY: "test-key" },
    }).pipe(Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, runner));

    return { adapter };
  });

AdapterContract.suite("CursorAdapterV2", {
  driver: CursorAgentSdk.CURSOR_PROVIDER,
  defaultModel: "default",
  layer: cursorPlatformLayer,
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
              Effect.as(makeCursorResult("cancelled")),
            ),
            cancel: Deferred.succeed(cancelled, undefined).pipe(Effect.asVoid),
          }),
      });
      return { adapter, awaitTurnStarted: Deferred.await(started) };
    }),
  runtimeRequest: {
    unsupported:
      "CursorAdapterV2 handles tool permissions via SDK workspace policy without interactive runtime requests",
  },
  turnFailure: () =>
    makeTestCursorAdapter({
      onSend: ({ agentId, runId }) =>
        Effect.succeed({
          runId,
          agentId,
          wait: Effect.fail(cursorRunnerError("run.wait", new Error("Cursor model error"))),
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
          wait: Effect.fail(cursorRunnerError("run.wait", rateLimitError)),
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
          cursorRunnerError("worker", new Error("Cursor worker exited unexpectedly")),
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
                } as unknown as InteractionUpdate).pipe(Effect.as(makeCursorResult("finished"))),
              ),
            ),
            cancel: Effect.void,
            steer: (text) => Deferred.succeed(steered, text).pipe(Effect.as("complete_delivered")),
          }),
      });
      return { adapter, awaitTurnStarted: Deferred.await(started) };
    }),
});
