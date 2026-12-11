import {
  ProviderDriverKind,
  type ProviderInstallState,
  type ServerProviderCompatibilityAdvisory,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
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
import { antigravityCliTarget } from "./antigravityCliRelease.ts";
import type * as AntigravityInstallationImpl from "./AntigravityInstallation.ts";

const DRIVER = ProviderDriverKind.make("antigravity");

export class AntigravityInstallationError extends Schema.TaggedError<AntigravityInstallationError>()(
  "AntigravityInstallationError",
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

export interface AntigravityExecutable {
  readonly executablePath: string;
  readonly source: "override" | "managed" | "path";
  readonly version: string | null;
  readonly managedVersionDirectory: string | null;
}

export interface AntigravityInstallationService {
  readonly managedDirectory: string;
  readonly supported: boolean;
  readonly resolve: (
    binaryPath?: string,
    environment?: NodeJS.ProcessEnv,
  ) => Effect.Effect<AntigravityExecutable, AntigravityInstallationError>;
  /** Hold the lease until the spawned process has exited. */
  readonly acquire: (
    binaryPath?: string,
    environment?: NodeJS.ProcessEnv,
  ) => Effect.Effect<AntigravityExecutable, AntigravityInstallationError, Scope.Scope>;
  readonly compatibility: (
    version: string,
  ) => Effect.Effect<ServerProviderCompatibilityAdvisory | undefined>;
  /** The `agy` on PATH when this release can run it, else null. Never uses the managed runtime. */
  readonly resolveCompatiblePath: (
    environment?: NodeJS.ProcessEnv,
  ) => Effect.Effect<AntigravityExecutable | null, AntigravityInstallationError>;
  readonly start: Effect.Effect<ProviderInstallState, AntigravityInstallationError>;
  readonly cancel: (
    operationId: string,
  ) => Effect.Effect<ProviderInstallState, AntigravityInstallationError>;
  readonly state: Effect.Effect<ProviderInstallState>;
  readonly changes: Stream.Stream<ProviderInstallState>;
  readonly latestVersion: Effect.Effect<string | null>;
  readonly latestVersionChanges: Stream.Stream<string | null>;
  readonly checkForUpdate: Effect.Effect<void>;
  /** Re-fetches Google's raw CLI channel version, even if withdrawn, for update-runner checks. */
  readonly fetchChannelVersion: Effect.Effect<string | null>;
  readonly invalidateUpdateCheck: Effect.Effect<void>;
  readonly remove: (
    protectedBinaryPaths?: ReadonlyArray<string>,
  ) => Effect.Effect<void, AntigravityInstallationError>;
}

type AntigravityInstallationLiveEnv = Layer.Services<typeof AntigravityInstallationImpl.layerLive>;

let liveModulePromise: Promise<typeof AntigravityInstallationImpl> | undefined;
const loadAntigravityInstallationLive = (): Promise<typeof AntigravityInstallationImpl> =>
  (liveModulePromise ??= import("./AntigravityInstallation.ts").catch((error) => {
    liveModulePromise = undefined;
    throw error;
  }));

export class AntigravityInstallation extends Context.Service<
  AntigravityInstallation,
  AntigravityInstallationService
>()("t3/provider/AntigravityInstallationTag/AntigravityInstallation") {
  static readonly layer: Layer.Layer<
    AntigravityInstallation,
    never,
    AntigravityInstallationLiveEnv
  > = Layer.effect(
    AntigravityInstallation,
    Effect.gen(function* () {
      const scope = yield* Effect.scope;
      const services = yield* Effect.context<AntigravityInstallationLiveEnv>();
      const config = yield* ServerConfig.ServerConfig;
      const path = yield* Path.Path;
      const platform = yield* HostProcess.Platform;
      const arch = yield* HostProcess.Architecture;
      const supported = antigravityCliTarget(platform, arch) !== null;
      const managedDirectory = path.join(
        config.baseDir,
        "tools",
        "antigravity-acp",
        `${platform}-${arch}`,
      );
      const stateRef = yield* SubscriptionRef.make<ProviderInstallState>({
        driver: DRIVER,
        operationId: null,
        phase: "idle",
        downloadedBytes: 0,
        totalBytes: null,
        version: null,
        installedVersion: null,
        canRemove: false,
        message: null,
      });
      const latestVersionRef = yield* SubscriptionRef.make<string | null>(null);
      const mutex = yield* Semaphore.make(1);
      let cached: AntigravityInstallationService | undefined;

      const load: Effect.Effect<AntigravityInstallationService, AntigravityInstallationError> =
        mutex.withPermits(1)(
          Effect.uninterruptible(
            Effect.gen(function* () {
              if (cached !== undefined) return cached;
              const mod = yield* Effect.tryPromise({
                try: loadAntigravityInstallationLive,
                catch: (cause) =>
                  new AntigravityInstallationError({
                    operation: "load",
                    detail: "Failed to load Antigravity installation service.",
                    cause,
                  }),
              });
              const built = yield* Layer.buildWithScope(mod.layerLive, scope).pipe(
                Effect.provideContext(services),
              );
              const real = Context.get(built, AntigravityInstallation);
              yield* SubscriptionRef.set(stateRef, yield* real.state);
              yield* real.changes.pipe(
                Stream.runForEach((next) => SubscriptionRef.set(stateRef, next)),
                Effect.forkIn(scope),
              );
              yield* SubscriptionRef.set(latestVersionRef, yield* real.latestVersion);
              yield* real.latestVersionChanges.pipe(
                Stream.runForEach((next) => SubscriptionRef.set(latestVersionRef, next)),
                Effect.forkIn(scope),
              );
              cached = real;
              return real;
            }),
          ),
        );

      return AntigravityInstallation.of({
        managedDirectory,
        supported,
        resolve: Effect.fn("AntigravityInstallation.resolve")(function* (binaryPath, environment) {
          const real = yield* load;
          return yield* real.resolve(binaryPath, environment);
        }),
        acquire: Effect.fn("AntigravityInstallation.acquire")(function* (binaryPath, environment) {
          const real = yield* load;
          return yield* real.acquire(binaryPath, environment);
        }),
        compatibility: Effect.fn("AntigravityInstallation.compatibility")(function* (version) {
          const real = yield* Effect.orDie(load);
          return yield* real.compatibility(version);
        }),
        resolveCompatiblePath: Effect.fn("AntigravityInstallation.resolveCompatiblePath")(
          function* (environment) {
            const real = yield* load;
            return yield* real.resolveCompatiblePath(environment);
          },
        ),
        start: Effect.flatMap(load, (real) => real.start),
        cancel: Effect.fn("AntigravityInstallation.cancel")(function* (operationId) {
          const real = yield* load;
          return yield* real.cancel(operationId);
        }),
        state: Effect.flatMap(Effect.orDie(load), (real) => real.state),
        // Once loaded, the copy in stateRef can lag a `start` that just ran.
        changes: Stream.suspend(() => cached?.changes ?? SubscriptionRef.changes(stateRef)),
        latestVersion: Effect.flatMap(Effect.orDie(load), (real) => real.latestVersion),
        latestVersionChanges: Stream.suspend(
          () => cached?.latestVersionChanges ?? SubscriptionRef.changes(latestVersionRef),
        ),
        checkForUpdate: Effect.flatMap(Effect.orDie(load), (real) => real.checkForUpdate),
        fetchChannelVersion: Effect.flatMap(Effect.orDie(load), (real) => real.fetchChannelVersion),
        invalidateUpdateCheck: Effect.suspend(() =>
          cached === undefined ? Effect.void : cached.invalidateUpdateCheck,
        ),
        remove: Effect.fn("AntigravityInstallation.remove")(function* (protectedBinaryPaths) {
          const real = yield* load;
          return yield* real.remove(protectedBinaryPaths);
        }),
      });
    }),
  );
}
