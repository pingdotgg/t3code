import type * as CursorAgentSdk from "@t3tools/provider-cursor/server/CursorAgentSdk";
import type * as CursorAgentSdkProcessRunner from "@t3tools/provider-cursor/server/CursorAgentSdkProcessRunner";
import type * as CursorSdk from "@t3tools/provider-cursor/server/CursorSdk";
import type * as OpenCodeRuntime from "@t3tools/provider-opencode/server/OpenCodeRuntime";
import type * as OpenCodeServerLedger from "@t3tools/provider-opencode/server/OpenCodeServerLedger";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as ProviderProcesses from "../process/providerProcesses.ts";
import { forkParked } from "../serverActivation.ts";

type OpenCodeRuntimeEnv =
  | Exclude<Layer.Services<typeof OpenCodeRuntime.layer>, OpenCodeServerLedger.OpenCodeServerLedger>
  | Layer.Services<ReturnType<typeof OpenCodeServerLedger.layer>>
  | ServerConfig.ServerConfig;

type CursorSupportEnv =
  | Layer.Services<typeof CursorSdk.layer>
  | Layer.Services<ReturnType<typeof CursorAgentSdkProcessRunner.layer>>
  | Path.Path;

export type LazyProviderRuntimesEnv = OpenCodeRuntimeEnv | CursorSupportEnv;

export type OpenCodeRuntimeEntry = readonly [
  typeof OpenCodeRuntime.OpenCodeRuntime,
  OpenCodeRuntime.OpenCodeRuntime["Service"],
];

export type CursorSupportEntry = readonly [
  typeof CursorSdk.CursorSdk,
  CursorSdk.CursorSdk["Service"],
  typeof CursorAgentSdk.CursorAgentSdkRunner,
  CursorAgentSdk.CursorAgentSdkRunner["Service"],
];

export class LazyProviderRuntimeLoadError extends Schema.TaggedError<LazyProviderRuntimeLoadError>()(
  "LazyProviderRuntimeLoadError",
  {
    runtime: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to load ${this.runtime} runtime.`;
  }
}

export class LazyProviderRuntimes extends Context.Service<
  LazyProviderRuntimes,
  {
    readonly getOpenCodeRuntime: Effect.Effect<OpenCodeRuntimeEntry, LazyProviderRuntimeLoadError>;
    readonly getCursorSupport: Effect.Effect<CursorSupportEntry, LazyProviderRuntimeLoadError>;
  }
>()("t3/provider/LazyProviderRuntimes") {}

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

export const layer: Layer.Layer<LazyProviderRuntimes, never, LazyProviderRuntimesEnv> =
  Layer.effect(
    LazyProviderRuntimes,
    Effect.gen(function* () {
      const scope = yield* Effect.scope;
      const services = yield* Effect.context<LazyProviderRuntimesEnv>();
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const openCodeLedgerMutex = yield* Semaphore.make(1);
      const openCodeMutex = yield* Semaphore.make(1);
      const cursorMutex = yield* Semaphore.make(1);
      let cachedOpenCodeLedger:
        | readonly [
            typeof OpenCodeServerLedger.OpenCodeServerLedger,
            OpenCodeServerLedger.OpenCodeServerLedger["Service"],
          ]
        | undefined;
      let cachedOpenCode: OpenCodeRuntimeEntry | undefined;
      let cachedCursor: CursorSupportEntry | undefined;

      const getOpenCodeLedger = openCodeLedgerMutex.withPermits(1)(
        Effect.uninterruptible(
          Effect.gen(function* () {
            if (cachedOpenCodeLedger !== undefined) return cachedOpenCodeLedger;
            const ledgerMod = yield* Effect.tryPromise({
              try: () => import("@t3tools/provider-opencode/server/OpenCodeServerLedger"),
              catch: (cause) => new LazyProviderRuntimeLoadError({ runtime: "opencode", cause }),
            });
            const built = yield* Layer.buildWithScope(
              ledgerMod.layer({ stateDir: config.stateDir }),
              scope,
            ).pipe(Effect.provideContext(services));
            cachedOpenCodeLedger = [
              ledgerMod.OpenCodeServerLedger,
              Context.get(built, ledgerMod.OpenCodeServerLedger),
            ] as const;
            return cachedOpenCodeLedger;
          }),
        ),
      );

      // Reap orphaned OpenCode servers from a prior crash even if OpenCode is currently disabled,
      // without importing the OpenCode ledger when no ledger files exist.
      const openCodeLedgerDir = path.join(config.stateDir, "opencode-servers");
      yield* forkParked(
        fileSystem.readDirectory(openCodeLedgerDir).pipe(
          Effect.orElseSucceed((): ReadonlyArray<string> => []),
          Effect.flatMap((entries) =>
            entries.some((entry) => /^\d+\.json$/.test(entry))
              ? getOpenCodeLedger.pipe(
                  Effect.asVoid,
                  Effect.catch((cause) =>
                    Effect.logWarning("Failed to reap orphaned OpenCode servers.", { cause }),
                  ),
                )
              : Effect.void,
          ),
        ),
      );

      const getOpenCodeRuntime: Effect.Effect<OpenCodeRuntimeEntry, LazyProviderRuntimeLoadError> =
        openCodeMutex.withPermits(1)(
          Effect.uninterruptible(
            Effect.gen(function* () {
              if (cachedOpenCode !== undefined) return cachedOpenCode;
              const [runtimeMod, [ledgerTag, ledgerService]] = yield* Effect.all([
                Effect.tryPromise({
                  try: () => import("@t3tools/provider-opencode/server/OpenCodeRuntime"),
                  catch: (cause) =>
                    new LazyProviderRuntimeLoadError({ runtime: "opencode", cause }),
                }),
                getOpenCodeLedger,
              ]);
              const built = yield* Layer.buildWithScope(
                runtimeMod.layer.pipe(Layer.provide(Layer.succeed(ledgerTag, ledgerService))),
                scope,
              ).pipe(Effect.provideContext(services));
              cachedOpenCode = [
                runtimeMod.OpenCodeRuntime,
                Context.get(built, runtimeMod.OpenCodeRuntime),
              ] as const;
              return cachedOpenCode;
            }),
          ),
        );

      const getCursorSupport: Effect.Effect<CursorSupportEntry, LazyProviderRuntimeLoadError> =
        cursorMutex.withPermits(1)(
          Effect.uninterruptible(
            Effect.gen(function* () {
              if (cachedCursor !== undefined) return cachedCursor;
              const [sdkMod, agentSdkMod, runnerMod] = yield* Effect.tryPromise({
                try: () =>
                  Promise.all([
                    import("@t3tools/provider-cursor/server/CursorSdk"),
                    import("@t3tools/provider-cursor/server/CursorAgentSdk"),
                    import("@t3tools/provider-cursor/server/CursorAgentSdkProcessRunner"),
                  ]),
                catch: (cause) => new LazyProviderRuntimeLoadError({ runtime: "cursor", cause }),
              });
              const built = yield* Layer.buildWithScope(
                Layer.merge(
                  sdkMod.layer,
                  runnerMod.layer(
                    resolveCursorWorkerLaunch.pipe(Effect.provideService(Path.Path, path)),
                  ),
                ),
                scope,
              ).pipe(Effect.provideContext(services));
              cachedCursor = [
                sdkMod.CursorSdk,
                Context.get(built, sdkMod.CursorSdk),
                agentSdkMod.CursorAgentSdkRunner,
                Context.get(built, agentSdkMod.CursorAgentSdkRunner),
              ] as const;
              return cachedCursor;
            }),
          ),
        );

      return LazyProviderRuntimes.of({
        getOpenCodeRuntime,
        getCursorSupport,
      });
    }),
  );
