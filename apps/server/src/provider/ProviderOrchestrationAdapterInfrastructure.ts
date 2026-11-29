import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProviderProcesses from "../process/providerProcesses.ts";
import * as CursorAgentSdk from "@t3tools/provider-cursor/server/CursorAgentSdkRunner";
import * as Scope from "effect/Scope";
import * as Duration from "effect/Duration";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as CursorSdk from "@t3tools/provider-cursor/server/CursorSdk";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as HostProcess from "@t3tools/shared/HostProcess";

export type ProviderOrchestrationAdapterInfrastructure =
  | CursorAgentSdk.CursorAgentSdkRunner
  | CursorSdk.CursorSdk
  | IdAllocator.IdAllocatorV2;

// Subagent threads created before short ids keep their stored id when an adapter resumes them.
export const layerIdAllocator = Layer.unwrap(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly threadId: string }>`
      SELECT thread_id AS "threadId" FROM orchestration_v2_projection_threads
      WHERE thread_id LIKE 'thread:provider:%'
    `.pipe(
      Effect.catch((cause) =>
        Effect.logWarning("orchestration-v2.legacy-subagent-thread-ids-unavailable", {
          cause,
        }).pipe(Effect.as([])),
      ),
    );
    return IdAllocator.layerWithLegacySubagentThreads(new Set(rows.map((row) => row.threadId)));
  }),
);

const resolveCursorWorkerLaunch = Effect.gen(function* () {
  const path = yield* Path.Path;
  const command = yield* HostProcess.ExecutablePath;
  const isExecutable = yield* HostProcess.IsExecutable;
  const providerProcesses = yield* ProviderProcesses.ProviderProcesses;
  // In a bundle import.meta.url is bin.mjs; development and tests use this source module.
  const entry = yield* path
    .fromFileUrl(
      new URL(import.meta.url.endsWith(".ts") ? "../bin.ts" : "./bin.mjs", import.meta.url),
    )
    .pipe(Effect.orDie);
  return {
    command,
    args: [...(isExecutable ? [] : [entry]), "__cursor-sdk-worker"],
    ...(providerProcesses.register === undefined
      ? {}
      : { registerProcess: providerProcesses.register }),
  };
});

/** Reuse the continuation worker's exact layer reference so memoization shares one queue. */
export const layer = Layer.mergeAll(
  Layer.effect(
    CursorAgentSdk.CursorAgentSdkRunner,
    Effect.gen(function* () {
      const scope = yield* Scope.Scope;
      const path = yield* Path.Path;
      const initialize = Effect.gen(function* () {
        const runner = yield* Effect.tryPromise({
          try: () => import("@t3tools/provider-cursor/server/CursorAgentSdkProcessRunner"),
          catch: (cause) => new CursorAgentSdk.CursorAgentSdkRunnerError({ method: "load", cause }),
        });
        const context = yield* Layer.build(
          runner.layer(resolveCursorWorkerLaunch.pipe(Effect.provideService(Path.Path, path))),
        );
        return yield* CursorAgentSdk.CursorAgentSdkRunner.pipe(Effect.provideContext(context));
      });
      const context = yield* Effect.context<Effect.Services<typeof initialize>>();
      const cached = yield* Effect.cachedWithTTL(
        initialize.pipe(Effect.provideContext(context), Effect.provideService(Scope.Scope, scope)),
        (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
      );
      const getRunner = cached.pipe(Effect.forkIn(scope), Effect.flatMap(Fiber.join));
      return CursorAgentSdk.CursorAgentSdkRunner.of({
        open: Effect.fn("LazyCursorAgentSdkRunner.open")((input) =>
          getRunner.pipe(Effect.flatMap((runner) => runner.open(input))),
        ),
        assertComplete: Effect.void,
        textGenerate: Effect.fn("LazyCursorAgentSdkRunner.textGenerate")((input) =>
          getRunner.pipe(Effect.flatMap((runner) => runner.textGenerate!(input))),
        ),
      });
    }),
  ),
  CursorSdk.layer,
  layerIdAllocator,
  ProviderContinuationRequests.layer,
);
