import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import { ChildProcessSpawner } from "effect/process";

import { ClaudeAgentSdkQueryRunner } from "../orchestration-v2/Adapters/ClaudeAgentSdkQueryRunner.ts";
import { CodexAppServerClientFactory } from "../orchestration-v2/Adapters/CodexAppServerClientFactory.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ProviderProcesses from "../process/providerProcesses.ts";
import type * as CursorAgentSdk from "@t3tools/provider-cursor/server/CursorAgentSdk";
import * as CursorAgentSdkProcessRunner from "@t3tools/provider-cursor/server/CursorAgentSdkProcessRunner";
import * as CursorSdk from "@t3tools/provider-cursor/server/CursorSdk";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { cacheSuccessfulEffect } from "./SuccessfulEffectCache.ts";

export type ProviderOrchestrationAdapterInfrastructure =
  | ClaudeAgentSdkQueryRunner
  | CodexAppServerClientFactory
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

const layerClaudeQueryRunner = Layer.effect(
  ClaudeAgentSdkQueryRunner,
  Effect.gen(function* () {
    const runnerServices = yield* Effect.context<
      | ChildProcessSpawner.ChildProcessSpawner
      | FileSystem.FileSystem
      | SecureRandom.SecureRandom
      | Path.Path
      | PortScanner.PortDiscovery
      | ProviderEventLoggers.ProviderEventLoggers
      | Scope.Scope
    >();
    const loadContext = yield* cacheSuccessfulEffect(
      Effect.promise(() => import("../orchestration-v2/Adapters/ClaudeAdapter.ts")).pipe(
        Effect.flatMap((adapterModule) => Layer.build(adapterModule.layerQueryRunner)),
        Effect.provide(runnerServices),
      ),
    );
    const runner = (context: Context.Context<ClaudeAgentSdkQueryRunner>) =>
      Context.get(context, ClaudeAgentSdkQueryRunner);
    return ClaudeAgentSdkQueryRunner.of({
      allocateSessionId: Effect.flatMap(
        loadContext,
        (context) => runner(context).allocateSessionId,
      ),
      open: Effect.fn("ClaudeAgentSdkQueryRunner.open")((input) =>
        Effect.flatMap(loadContext, (context) => runner(context).open(input)),
      ),
      forkSession: Effect.fn("ClaudeAgentSdkQueryRunner.forkSession")((input) =>
        Effect.flatMap(loadContext, (context) => runner(context).forkSession(input)),
      ),
      subagentLaunchToolUseId: Effect.fn("ClaudeAgentSdkQueryRunner.subagentLaunchToolUseId")(
        (input) =>
          Effect.flatMap(loadContext, (context) => runner(context).subagentLaunchToolUseId(input)),
      ),
      subagentModel: Effect.fn("ClaudeAgentSdkQueryRunner.subagentModel")((input) =>
        Effect.flatMap(loadContext, (context) => runner(context).subagentModel(input)),
      ),
      assertComplete: Effect.flatMap(loadContext, (context) => runner(context).assertComplete),
    });
  }),
);

const layerCodexAppServerClientFactory = Layer.effect(
  CodexAppServerClientFactory,
  Effect.gen(function* () {
    const factoryServices = yield* Effect.context<
      | ChildProcessSpawner.ChildProcessSpawner
      | PortScanner.PortDiscovery
      | ProviderEventLoggers.ProviderEventLoggers
      | Scope.Scope
    >();
    const loadContext = yield* cacheSuccessfulEffect(
      Effect.promise(() => import("../orchestration-v2/Adapters/CodexAdapter.ts")).pipe(
        Effect.flatMap((adapterModule) => Layer.build(adapterModule.layerAppServerClientFactory)),
        Effect.provide(factoryServices),
      ),
    );
    return CodexAppServerClientFactory.of({
      open: Effect.fn("CodexAppServerClientFactory.open")((input) =>
        Effect.flatMap(loadContext, (context) =>
          Context.get(context, CodexAppServerClientFactory).open(input),
        ),
      ),
    });
  }),
);

/** Reuse the continuation worker's exact layer reference so memoization shares one queue. */
export const layer = Layer.mergeAll(
  layerClaudeQueryRunner,
  layerCodexAppServerClientFactory,
  Layer.unwrap(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      return CursorAgentSdkProcessRunner.layer(
        resolveCursorWorkerLaunch.pipe(Effect.provideService(Path.Path, path)),
      );
    }),
  ),
  CursorSdk.layer,
  layerIdAllocator,
  ProviderContinuationRequests.layer,
);
