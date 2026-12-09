import {
  type CodexSettings,
  ProviderDriverKind,
  type ProviderSetupError,
  type ServerProvider,
  TextGenerationError,
} from "@t3tools/contracts";
import type { ProviderAdapterDriverCreateInput } from "@t3tools/provider-core/server/adapterDriver";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import { CodexProviderCapabilitiesV2 } from "../../orchestration-v2/Adapters/CodexCapabilitiesV2.ts";
import type {
  CodexAdapterV2DriverEnv,
  CodexAdapterV2Options,
  createCodexAdapterV2 as CreateCodexAdapterV2,
} from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import type { makeCodexTextGeneration as MakeCodexTextGeneration } from "../../textGeneration/CodexTextGeneration.ts";
import type { CodexEffectiveRuntime } from "../CodexManagedRuntime.ts";

type CodexTextGenerationSnapshot = Pick<ServerProvider, "models" | "version" | "installedVersion">;

const CODEX_PROVIDER = ProviderDriverKind.make("codex");

let codexAdapterModulePromise:
  | Promise<typeof import("../../orchestration-v2/Adapters/CodexAdapterV2.ts")>
  | undefined;
let codexTextGenerationModulePromise:
  | Promise<typeof import("../../textGeneration/CodexTextGeneration.ts")>
  | undefined;

function loadCodexAdapterModule() {
  if (codexAdapterModulePromise === undefined) {
    codexAdapterModulePromise = import("../../orchestration-v2/Adapters/CodexAdapterV2.ts").catch(
      (error) => {
        codexAdapterModulePromise = undefined;
        throw error;
      },
    );
  }
  return codexAdapterModulePromise;
}

function loadCodexTextGenerationModule() {
  if (codexTextGenerationModulePromise === undefined) {
    codexTextGenerationModulePromise = import("../../textGeneration/CodexTextGeneration.ts").catch(
      (error) => {
        codexTextGenerationModulePromise = undefined;
        throw error;
      },
    );
  }
  return codexTextGenerationModulePromise;
}

export const makeLazyCodexAdapterV2 = Effect.fn("CodexLazyRuntime.makeLazyCodexAdapterV2")(
  function* (
    input: ProviderAdapterDriverCreateInput<CodexSettings>,
    hooks: Pick<
      CodexAdapterV2Options,
      "onUsageLimits" | "resolveRuntime" | "compatibility" | "models"
    > = {},
  ) {
    const services = yield* Effect.context<
      CodexAdapterV2DriverEnv | Effect.Services<ReturnType<typeof CreateCodexAdapterV2>>
    >();
    const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
    yield* mcpSessions.showsApprovalRequests(input.instanceId);
    const instanceScope = yield* Effect.scope;
    const mutex = yield* Semaphore.make(1);
    let cached: ProviderAdapter.ProviderAdapterV2["Service"] | undefined;

    const loadAdapter: Effect.Effect<
      ProviderAdapter.ProviderAdapterV2["Service"],
      ProviderAdapter.ProviderAdapterV2Error
    > = mutex.withPermits(1)(
      Effect.gen(function* () {
        if (cached !== undefined) return cached;
        const mod = yield* Effect.tryPromise({
          try: loadCodexAdapterModule,
          catch: (cause) =>
            new ProviderAdapter.ProviderAdapterCapabilitiesError({
              driver: CODEX_PROVIDER,
              cause,
            }),
        });
        const built = yield* mod.createCodexAdapterV2(input, hooks).pipe(
          Effect.provide(services),
          Effect.provideService(Scope.Scope, instanceScope),
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterCapabilitiesError({
                driver: CODEX_PROVIDER,
                cause,
              }),
          ),
        );
        cached = built;
        return built;
      }),
    );

    return ProviderAdapter.ProviderAdapterV2.of({
      instanceId: input.instanceId,
      driver: CODEX_PROVIDER,
      checksVersionAtHandshake: hooks.compatibility !== undefined,
      getCapabilities: Effect.fn("ProviderAdapter.ProviderAdapterV2.getCapabilities")(function () {
        return Effect.succeed(CodexProviderCapabilitiesV2);
      }),
      planSelectionTransition: Effect.fn(
        "ProviderAdapter.ProviderAdapterV2.planSelectionTransition",
      )(function () {
        return Effect.succeed(turnScopedSelectionTransition());
      }),
      openSession: Effect.fn("ProviderAdapter.ProviderAdapterV2.openSession")(
        function* (sessionInput) {
          const adapter = yield* loadAdapter;
          return yield* adapter.openSession(sessionInput);
        },
      ),
    });
  },
);

type CodexTextGenerationEnv = Effect.Services<ReturnType<typeof MakeCodexTextGeneration>>;

export const makeLazyCodexTextGeneration = Effect.fn(
  "CodexLazyRuntime.makeLazyCodexTextGeneration",
)(function* (
  codexConfig: CodexSettings,
  environment?: NodeJS.ProcessEnv,
  getSnapshot?: Effect.Effect<CodexTextGenerationSnapshot>,
  resolveRuntime?: Effect.Effect<CodexEffectiveRuntime, ProviderSetupError, Scope.Scope>,
) {
  const services = yield* Effect.context<CodexTextGenerationEnv>();
  const mutex = yield* Semaphore.make(1);
  let cached: ProviderTextGeneration | undefined;

  const loadGeneration = (
    operation: string,
  ): Effect.Effect<ProviderTextGeneration, TextGenerationError> =>
    mutex.withPermits(1)(
      Effect.gen(function* () {
        if (cached !== undefined) return cached;
        const mod = yield* Effect.tryPromise({
          try: loadCodexTextGenerationModule,
          catch: (cause) =>
            new TextGenerationError({
              operation,
              detail: "Failed to load Codex text generation.",
              cause,
            }),
        });
        const built = yield* mod
          .makeCodexTextGeneration(codexConfig, environment, getSnapshot, resolveRuntime)
          .pipe(Effect.provide(services));
        cached = built;
        return built;
      }),
    );

  return {
    generateTranscriptionPostProcessing: (input) =>
      loadGeneration("generateTranscriptionPostProcessing").pipe(
        Effect.flatMap((gen) => gen.generateTranscriptionPostProcessing(input)),
      ),
    generateCommitMessage: (input) =>
      loadGeneration("generateCommitMessage").pipe(
        Effect.flatMap((gen) => gen.generateCommitMessage(input)),
      ),
    generatePrContent: (input) =>
      loadGeneration("generatePrContent").pipe(
        Effect.flatMap((gen) => gen.generatePrContent(input)),
      ),
    generateBranchName: (input) =>
      loadGeneration("generateBranchName").pipe(
        Effect.flatMap((gen) => gen.generateBranchName(input)),
      ),
    generateThreadTitle: (input) =>
      loadGeneration("generateThreadTitle").pipe(
        Effect.flatMap((gen) => gen.generateThreadTitle(input)),
      ),
    generateReviewGuide: (input) =>
      loadGeneration("generateReviewGuide").pipe(
        Effect.flatMap((gen) => gen.generateReviewGuide(input)),
      ),
  } satisfies ProviderTextGeneration;
});
