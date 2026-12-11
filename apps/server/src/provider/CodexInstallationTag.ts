import {
  ProviderDriverKind,
  type ProviderInstallState,
  type ServerProviderCompatibilityAdvisory,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerConfig from "../config.ts";
import type * as CodexInstallationImpl from "./CodexInstallation.ts";

const DRIVER = ProviderDriverKind.make("codex");

export class CodexInstallationError extends Schema.TaggedError<CodexInstallationError>()(
  "CodexInstallationError",
  {
    operation: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    return this.detail;
  }
}

export interface CodexExecutable {
  readonly executablePath: string;
  readonly source: "managed" | "local";
  readonly version: string;
  readonly managedVersionDirectory: string | null;
}

export interface CodexInstallationService {
  readonly managedDirectory: string;
  readonly resolve: () => Effect.Effect<CodexExecutable, CodexInstallationError>;
  readonly acquire: () => Effect.Effect<CodexExecutable, CodexInstallationError, Scope.Scope>;
  readonly compatibility: (
    version: string,
  ) => Effect.Effect<ServerProviderCompatibilityAdvisory | undefined>;
  readonly start: Effect.Effect<ProviderInstallState, CodexInstallationError>;
  readonly cancel: (
    operationId: string,
  ) => Effect.Effect<ProviderInstallState, CodexInstallationError>;
  readonly state: Effect.Effect<ProviderInstallState>;
  readonly changes: Stream.Stream<ProviderInstallState>;
  /**
   * Looks up OpenAI's newest Codex release, at most hourly, and offers it
   * through `state.version` when it is newer than the managed install.
   */
  readonly checkForUpdate: Effect.Effect<void>;
  readonly remove: (
    protectedBinaryPaths?: ReadonlyArray<string>,
  ) => Effect.Effect<void, CodexInstallationError>;
}

type CodexInstallationLiveEnv = Layer.Services<typeof CodexInstallationImpl.layerLive>;

let liveModulePromise: Promise<typeof CodexInstallationImpl> | undefined;
const loadCodexInstallationLive = (): Promise<typeof CodexInstallationImpl> =>
  (liveModulePromise ??= import("./CodexInstallation.ts").catch((error) => {
    liveModulePromise = undefined;
    throw error;
  }));

export class CodexInstallation extends Context.Service<
  CodexInstallation,
  CodexInstallationService
>()("t3/provider/CodexInstallationTag/CodexInstallation") {
  static readonly layer: Layer.Layer<CodexInstallation, never, CodexInstallationLiveEnv> =
    Layer.effect(
      CodexInstallation,
      Effect.gen(function* () {
        const scope = yield* Effect.scope;
        const services = yield* Effect.context<CodexInstallationLiveEnv>();
        const config = yield* ServerConfig.ServerConfig;
        const path = yield* Path.Path;
        const managedDirectory = path.join(config.baseDir, "tools", "codex");
        const stateRef = yield* SubscriptionRef.make<ProviderInstallState>({
          driver: DRIVER,
          operationId: null,
          phase: "idle",
          downloadedBytes: 0,
          totalBytes: null,
          version: null,
          installedVersion: null,
          executablePath: null,
          canRemove: false,
          message: null,
        });
        const mutex = yield* Semaphore.make(1);
        let cached: CodexInstallationService | undefined;

        const load: Effect.Effect<CodexInstallationService, CodexInstallationError> =
          mutex.withPermits(1)(
            Effect.uninterruptible(
              Effect.gen(function* () {
                if (cached !== undefined) return cached;
                const mod = yield* Effect.tryPromise({
                  try: loadCodexInstallationLive,
                  catch: (cause) =>
                    new CodexInstallationError({
                      operation: "load",
                      detail: "Failed to load Codex installation service.",
                      cause,
                    }),
                });
                const built = yield* Layer.buildWithScope(mod.layerLive, scope).pipe(
                  Effect.provideContext(services),
                );
                const real = Context.get(built, CodexInstallation);
                yield* SubscriptionRef.set(stateRef, yield* real.state);
                yield* real.changes.pipe(
                  Stream.runForEach((next) => SubscriptionRef.set(stateRef, next)),
                  Effect.forkIn(scope),
                );
                cached = real;
                return real;
              }),
            ),
          );

        return CodexInstallation.of({
          managedDirectory,
          resolve: Effect.fn("CodexInstallation.resolve")(function* () {
            const real = yield* load;
            return yield* real.resolve();
          }),
          acquire: Effect.fn("CodexInstallation.acquire")(function* () {
            const real = yield* load;
            return yield* real.acquire();
          }),
          compatibility: Effect.fn("CodexInstallation.compatibility")(function* (version) {
            const real = yield* Effect.orDie(load);
            return yield* real.compatibility(version);
          }),
          start: Effect.flatMap(load, (real) => real.start),
          cancel: Effect.fn("CodexInstallation.cancel")(function* (operationId) {
            const real = yield* load;
            return yield* real.cancel(operationId);
          }),
          state: Effect.flatMap(Effect.orDie(load), (real) => real.state),
          // Once loaded, the copy in stateRef can lag a `start` that just ran.
          changes: Stream.suspend(() => cached?.changes ?? SubscriptionRef.changes(stateRef)),
          checkForUpdate: Effect.flatMap(Effect.orDie(load), (real) => real.checkForUpdate),
          remove: Effect.fn("CodexInstallation.remove")(function* (protectedBinaryPaths) {
            const real = yield* load;
            return yield* real.remove(protectedBinaryPaths);
          }),
        });
      }),
    );
}
