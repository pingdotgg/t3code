import {
  type OrchestrationV2ProviderCapabilities,
  type ProviderDriverKind,
  type ProviderInstanceId,
  TextGenerationError,
} from "@t3tools/contracts";
import * as Cache from "effect/Cache";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import {
  ProviderAdapterCapabilitiesError,
  ProviderAdapterOpenSessionError,
  ProviderAdapter,
  type ProviderAdapterError,
} from "./ProviderAdapter.ts";
import type {
  ProviderSelectionTransitionInput,
  ProviderSelectionTransitionPlan,
} from "./selectionTransition.ts";
import {
  supportedTextGenerationOperations,
  type TextGenerationSupport,
} from "./textGenerationSupport.ts";
import type { ProviderTextGenerationRuntime, ProviderTextGeneration } from "./textGeneration.ts";

const isTextGenerationError = Schema.is(TextGenerationError);

class ProviderModuleLoadError extends Schema.TaggedError<ProviderModuleLoadError>()(
  "ProviderModuleLoadError",
  { cause: Schema.Defect() },
) {}

export const loadProviderModule = Effect.fn("ProviderAdapter.loadModule")(function <A>(
  load: () => Promise<A>,
) {
  return Effect.tryPromise({
    try: load,
    catch: (cause) => new ProviderModuleLoadError({ cause }),
  });
});

// Text generation drivers combine their import and construction in one effect.
const failOnDefect = Effect.catchDefect((cause) =>
  Effect.fail(new ProviderModuleLoadError({ cause })),
);

export interface LazyProviderAdapterOptions<Module, E, R> {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly checksVersionAtHandshake?: boolean;
  readonly requiresInstallationWhileRunning?: boolean;
  readonly viewedIdlePolicy?: NonNullable<ProviderAdapter["Service"]["viewedIdlePolicy"]>;
  readonly retired?: Effect.Effect<void>;
  /**
   * Capabilities reported until the adapter loads. Omit to load the adapter on the first call.
   */
  readonly getCapabilities?: () => Effect.Effect<
    OrchestrationV2ProviderCapabilities,
    ProviderAdapterError
  >;
  readonly planSelectionTransition: (
    input: ProviderSelectionTransitionInput,
  ) => Effect.Effect<ProviderSelectionTransitionPlan, ProviderAdapterError>;
  readonly hasNeedsOwnTurn?: boolean;
  readonly loadModule: () => Promise<Module>;
  readonly create: (
    module: Module,
  ) => Effect.Effect<ProviderAdapter["Service"], E, R | Scope.Scope>;
}

/**
 * A viewer can start the import. Only a session or a capability read without
 * a static answer can construct the adapter.
 */
export const makeLazyProviderAdapter = Effect.fn("ProviderAdapter.makeLazy")(function* <
  Module,
  E,
  R,
>(options: LazyProviderAdapterOptions<Module, E, R>) {
  const ownerScope = yield* Effect.scope;
  const services = yield* Effect.context<R>();
  let loaded: ProviderAdapter["Service"] | undefined;

  // A send can arrive while the import is pending. Only the module is safe to
  // prepare on a read, since construction can touch the provider's home directory.
  let modulePromise: Promise<Module> | undefined;
  const loadModule = loadProviderModule(
    () =>
      (modulePromise ??= options.loadModule().catch((cause) => {
        modulePromise = undefined;
        throw cause;
      })),
  );
  const preload = Effect.suspend(() =>
    modulePromise
      ? Effect.void
      : loadModule.pipe(
          Effect.ignore,
          Effect.forkIn(ownerScope, { startImmediately: true }),
          Effect.asVoid,
        ),
  );

  const cache = yield* Cache.makeWith(
    (_key: "adapter") =>
      Effect.gen(function* () {
        const scope = yield* Scope.fork(ownerScope);
        const adapter = yield* loadModule.pipe(
          Effect.flatMap(options.create),
          Scope.provide(scope),
          Effect.provide(services),
          Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
        );
        loaded = adapter;
        return adapter;
      }),
    {
      capacity: 1,
      // Failed loads retry on the next session open instead of poisoning the instance.
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
    },
  );

  return ProviderAdapter.of({
    instanceId: options.instanceId,
    preload,
    driver: options.driver,
    ...(options.checksVersionAtHandshake === undefined
      ? {}
      : { checksVersionAtHandshake: options.checksVersionAtHandshake }),
    ...(options.viewedIdlePolicy && { viewedIdlePolicy: options.viewedIdlePolicy }),
    ...(options.requiresInstallationWhileRunning && { requiresInstallationWhileRunning: true }),
    ...(options.retired === undefined ? {} : { retired: options.retired }),
    // Once loaded, the adapter is authoritative: it can learn capabilities from the live runtime.
    getCapabilities: Effect.fn("ProviderAdapter.lazyGetCapabilities")(function* () {
      if (loaded !== undefined) return yield* loaded.getCapabilities();
      if (options.getCapabilities !== undefined) return yield* options.getCapabilities();
      const adapter = yield* Cache.get(cache, "adapter").pipe(
        Effect.mapError(
          (cause) => new ProviderAdapterCapabilitiesError({ driver: options.driver, cause }),
        ),
      );
      return yield* adapter.getCapabilities();
    }),
    planSelectionTransition: options.planSelectionTransition,
    ...(options.hasNeedsOwnTurn
      ? {
          needsOwnTurn: (input) =>
            loaded?.needsOwnTurn ? loaded.needsOwnTurn(input) : Effect.succeed(false),
        }
      : {}),
    openSession: Effect.fn("ProviderAdapter.lazyOpenSession")(function* (input) {
      const adapter = yield* Cache.get(cache, "adapter").pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterOpenSessionError({
              driver: options.driver,
              providerSessionId: input.providerSessionId,
              cause,
            }),
        ),
      );
      return yield* adapter.openSession(input);
    }),
  });
});

export interface LazyProviderTextGenerationOptions<E, R> extends TextGenerationSupport {
  readonly driver: ProviderDriverKind;
  readonly load: Effect.Effect<ProviderTextGeneration, E, R | Scope.Scope>;
}

/**
 * Defers importing and constructing a provider's text-generation service until a
 * text-generation method is invoked.
 */
export const makeLazyProviderTextGeneration = Effect.fn("ProviderTextGeneration.makeLazy")(
  function* <E, R>(options: LazyProviderTextGenerationOptions<E, R>) {
    const ownerScope = yield* Effect.scope;
    const services = yield* Effect.context<R>();

    const cache = yield* Cache.makeWith(
      (_key: "textGeneration") =>
        Effect.gen(function* () {
          const scope = yield* Scope.fork(ownerScope);
          return yield* options.load.pipe(
            failOnDefect,
            Scope.provide(scope),
            Effect.provide(services),
            Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
          );
        }),
      {
        capacity: 1,
        timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
      },
    );

    const resolve = (operation: string) =>
      Cache.get(cache, "textGeneration").pipe(
        Effect.mapError((cause) =>
          isTextGenerationError(cause)
            ? cause
            : new TextGenerationError({
                operation,
                detail: `Failed to load ${options.driver} text generation.`,
                cause,
              }),
        ),
      );

    return {
      supportedOperations: supportedTextGenerationOperations(options),
      generateModelEvaluation: (input) =>
        Effect.flatMap(resolve("generateModelEvaluation"), (service) =>
          service.generateModelEvaluation(input),
        ),
      generateKnowledgeCandidates: (input) =>
        Effect.flatMap(resolve("generateKnowledgeCandidates"), (service) =>
          service.generateKnowledgeCandidates(input),
        ),
      generateConversationSummary: (input) =>
        Effect.flatMap(resolve("generateConversationSummary"), (service) =>
          service.generateConversationSummary(input),
        ),
      curateProjectMemory: (input) =>
        Effect.flatMap(resolve("curateProjectMemory"), (service) =>
          service.curateProjectMemory(input),
        ),
      checkFactStanding: (input) =>
        Effect.flatMap(resolve("checkFactStanding"), (service) => service.checkFactStanding(input)),
      generateTranscriptionPostProcessing: (input) =>
        Effect.flatMap(resolve("generateTranscriptionPostProcessing"), (service) =>
          service.generateTranscriptionPostProcessing(input),
        ),
      generateCommitMessage: (input) =>
        Effect.flatMap(resolve("generateCommitMessage"), (service) =>
          service.generateCommitMessage(input),
        ),
      generatePrContent: (input) =>
        Effect.flatMap(resolve("generatePrContent"), (service) => service.generatePrContent(input)),
      generateBranchName: (input) =>
        Effect.flatMap(resolve("generateBranchName"), (service) =>
          service.generateBranchName(input),
        ),
      generateThreadTitle: (input) =>
        Effect.flatMap(resolve("generateThreadTitle"), (service) =>
          service.generateThreadTitle(input),
        ),
      generateReviewGuide: (input) =>
        Effect.flatMap(resolve("generateReviewGuide"), (service) =>
          service.generateReviewGuide(input),
        ),
    } satisfies ProviderTextGenerationRuntime;
  },
);
