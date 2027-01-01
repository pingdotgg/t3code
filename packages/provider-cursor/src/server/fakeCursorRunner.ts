import type { InteractionUpdate, RunResult } from "@cursor/sdk";
import { ProviderInstanceId, ProviderSessionId, ThreadId } from "@t3tools/contracts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import { makeCursorAdapterV2 } from "./adapter.ts";
import * as CursorAgentSdk from "./CursorAgentSdk.ts";

export const CURSOR_TEST_LAYER = Layer.mergeAll(
  Layer.succeed(HostProcess.Platform, "linux"),
  ProviderContinuationRequests.layer,
).pipe(Layer.provideMerge(AdapterHarness.testLayer()));

export const cursorRunResult = (
  status: "finished" | "cancelled" = "finished",
  extra: { readonly id?: string } = {},
): RunResult => ({
  id: "native-cursor-run",
  requestId: "native-request",
  status,
  model: { id: "composer-2.5" },
  durationMs: 1,
  ...extra,
});

export interface FakeCursorRunnerOptions {
  readonly agentId?: string;
  readonly onSend: (send: {
    readonly emitDelta: (update: InteractionUpdate) => Effect.Effect<void>;
    readonly agentId: string;
    readonly runId: string;
  }) => Effect.Effect<CursorAgentSdk.CursorAgentSdkRun, CursorAgentSdk.CursorAgentSdkRunnerError>;
}

const makeCursorRunner = (options: FakeCursorRunnerOptions) => {
  const agentId = options.agentId ?? "cursor-agent-1";
  let sends = 0;
  return CursorAgentSdk.CursorAgentSdkRunner.of({
    assertComplete: Effect.void,
    open: Effect.fn("CursorFake.open")(() =>
      Effect.succeed({
        agentId,
        listMessages: Effect.succeed([]),
        close: Effect.void,
        send: (input) =>
          (input.onPromptReady ?? Effect.void).pipe(
            Effect.mapError(
              (cause) =>
                new CursorAgentSdk.CursorAgentSdkRunnerError({ method: "run.start", cause }),
            ),
            Effect.andThen(
              Effect.suspend(() =>
                options.onSend({
                  emitDelta: (update) => input.onDelta?.(update).pipe(Effect.ignore) ?? Effect.void,
                  agentId,
                  runId: `native-cursor-run-${++sends}`,
                }),
              ),
            ),
          ),
      }),
    ),
  });
};

export const openCursorHarness = Effect.fn("CursorTest.openHarness")(function* (
  options: FakeCursorRunnerOptions,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cursor-v2-test-" });
  const instanceId = ProviderInstanceId.make("cursor");
  const threadId = ThreadId.make("cursor-test-thread");
  const adapter = yield* makeCursorAdapterV2({
    instanceId,
    environment: { HOME: workspace },
  }).pipe(
    Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, makeCursorRunner(options)),
    Effect.provide(TestProviderHost.layer({ cwd: workspace })),
  );
  const harness = yield* AdapterHarness.open(adapter, {
    threadId,
    providerSessionId: ProviderSessionId.make(`session-${threadId}`),
    modelSelection: { instanceId, model: "composer-2.5" },
    runtimePolicy: { runtimeMode: "full-access", cwd: workspace },
  });
  return { harness, thread: yield* harness.ensureThread() };
});
