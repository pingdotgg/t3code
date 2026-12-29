import {
  DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE,
  DESKTOP_UPDATE_IN_PROGRESS_TTL_MS,
} from "@t3tools/contracts/desktopBootstrap";
import * as NetService from "@t3tools/shared/Net";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Exit from "effect/Exit";
import * as FiberHandle from "effect/FiberHandle";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SynchronizedRef from "effect/SynchronizedRef";
import { msg } from "gt-i18n";

import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DesktopBackendConfiguration from "./DesktopBackendConfiguration.ts";
import * as DesktopBackendManager from "./DesktopBackendManager.ts";
import * as DesktopBackendRecoveryProcess from "./DesktopBackendRecoveryProcess.ts";
import * as DesktopHomeOwner from "./DesktopHomeOwner.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopTelemetryPublisher from "../telemetry/DesktopTelemetryPublisher.ts";
import * as DesktopBrowserHost from "../preview/DesktopBrowserHost.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as DesktopWslEnvironment from "../wsl/DesktopWslEnvironment.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { m } from "../i18n/messages.ts";

const { logInfo: logBackendPoolInfo, logWarning: logBackendPoolWarning } =
  DesktopObservability.makeComponentLogger("desktop-backend-pool");

const makeRecovery = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const supported =
    environment.platform === "linux" ||
    (environment.platform === "darwin" && environment.isPackaged);
  if (!supported) return undefined;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  return DesktopBackendRecoveryProcess.make({
    appDataDirectory: environment.appDataDirectory,
    stateDir: environment.stateDir,
    onRecovery: (pid) =>
      runFork(logBackendPoolInfo("recovering a backend left by a previous desktop", { pid })),
    onError: (operation) =>
      runFork(logBackendPoolWarning("desktop backend recovery failed", { operation })),
  });
});

export const recoverLocalBackend = makeRecovery.pipe(
  Effect.flatMap((recovery) =>
    recovery === undefined ? Effect.void : Effect.promise((signal) => recovery.recover(signal)),
  ),
);

const decodeServerRuntime = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ pid: Schema.Number, port: Schema.Number })),
);

export type BackendInstanceId = DesktopBackendManager.BackendInstanceId;
export const BackendInstanceId = DesktopBackendManager.BackendInstanceId;
export const PRIMARY_INSTANCE_ID = DesktopBackendManager.PRIMARY_INSTANCE_ID;
export type DesktopBackendInstance = DesktopBackendManager.DesktopBackendInstance;
export type BackendInstanceSpec = DesktopBackendManager.BackendInstanceSpec;

export class DesktopBackendPoolInstanceAlreadyRegisteredError extends Schema.TaggedError<DesktopBackendPoolInstanceAlreadyRegisteredError>()(
  "DesktopBackendPoolInstanceAlreadyRegisteredError",
  {
    id: Schema.String,
  },
) {
  override get message() {
    return `Backend instance "${this.id}" is already registered in the pool.`;
  }
}

export class DesktopBackendPoolCannotUnregisterPrimaryError extends Schema.TaggedError<DesktopBackendPoolCannotUnregisterPrimaryError>()(
  "DesktopBackendPoolCannotUnregisterPrimaryError",
  {},
) {
  override get message() {
    return "Refusing to unregister the primary backend from the pool.";
  }
}

export class DesktopBackendPool extends Context.Service<
  DesktopBackendPool,
  {
    readonly get: (id: BackendInstanceId) => Effect.Effect<Option.Option<DesktopBackendInstance>>;
    readonly list: Effect.Effect<readonly DesktopBackendInstance[]>;
    readonly primary: Effect.Effect<DesktopBackendInstance>;
    readonly register: (
      spec: BackendInstanceSpec,
    ) => Effect.Effect<DesktopBackendInstance, DesktopBackendPoolInstanceAlreadyRegisteredError>;
    readonly unregister: (
      id: BackendInstanceId,
    ) => Effect.Effect<void, DesktopBackendPoolCannotUnregisterPrimaryError>;
    readonly awaitClosing: Effect.Effect<void>;
  }
>()("@t3tools/desktop/backend/DesktopBackendPool") {}

export type BackendInstanceFactoryRequirements =
  | FileSystem.FileSystem
  | ChildProcessSpawner.ChildProcessSpawner
  | HttpClient.HttpClient
  | NetService.NetService
  | DesktopObservability.DesktopBackendOutputLogFactory
  | DesktopTelemetryPublisher.DesktopTelemetryPublisher
  | DesktopBrowserHost.DesktopBrowserHost
  | DesktopWslEnvironment.DesktopWslEnvironment;

interface ActiveRegisteredInstance {
  readonly _tag: "Active";
  readonly instance: DesktopBackendInstance;
  readonly scope: Option.Option<Scope.Closeable>;
}

interface ClosingRegisteredInstance {
  readonly _tag: "Closing";
  readonly done: Deferred.Deferred<void>;
}

type RegisteredInstance = ActiveRegisteredInstance | ClosingRegisteredInstance;

type RegisterAction =
  | { readonly _tag: "Registered"; readonly instance: DesktopBackendInstance }
  | { readonly _tag: "Wait"; readonly done: Deferred.Deferred<void> };

type UnregisterAction =
  | { readonly _tag: "Absent" }
  | { readonly _tag: "Wait"; readonly done: Deferred.Deferred<void> }
  | { readonly _tag: "Close"; readonly entry: ActiveRegisteredInstance };

export const layer = Layer.effect(
  DesktopBackendPool,
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const fileSystem = yield* FileSystem.FileSystem;
    const configuration = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;
    const desktopWindow = yield* DesktopWindow.DesktopWindow;
    const electronDialog = yield* ElectronDialog.ElectronDialog;
    const electronApp = yield* ElectronApp.ElectronApp;
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const appSettings = yield* DesktopAppSettings.DesktopAppSettings;
    const { primaryBackendStartup, databaseMigrationProgress } = yield* DesktopState.DesktopState;
    const recovery = yield* makeRecovery;
    // Parent instance scopes to the pool so shutdown runs stop finalizers before the OS kills backends.
    const layerScope = yield* Scope.Scope;
    const factoryContext = yield* Effect.context<BackendInstanceFactoryRequirements>();
    const homeOwnerContext = yield* Effect.context<
      FileSystem.FileSystem | Path.Path | DesktopEnvironment.DesktopEnvironment
    >();

    const updateMarkerPath = environment.path.join(
      environment.baseDir,
      "runtime",
      DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE,
    );
    const serverRuntimePath = environment.path.join(environment.stateDir, "server-runtime.json");
    // The server publishes its runtime after HTTP readiness. Until then an SSH launcher
    // finds nothing to adopt, so dropping the marker earlier lets it start a competing server.
    const releaseUpdateMarker = Effect.fn("desktop.backendPool.releaseUpdateMarker")(function* (
      httpBaseUrl: URL,
      pid: number,
    ) {
      const marker = yield* fileSystem.readFileString(updateMarkerPath).pipe(Effect.option);
      if (Option.isNone(marker)) {
        return;
      }
      yield* fileSystem.readFileString(serverRuntimePath).pipe(
        Effect.flatMap(decodeServerRuntime),
        Effect.map((runtime) => runtime.pid === pid && runtime.port === Number(httpBaseUrl.port)),
        Effect.orElseSucceed(() => false),
        Effect.repeat({
          until: (published) => published,
          schedule: Schedule.spaced(Duration.millis(100)),
        }),
        Effect.timeoutOption(Duration.millis(DESKTOP_UPDATE_IN_PROGRESS_TTL_MS)),
      );
      // A later update may have replaced the marker; that handoff is not ours to end.
      const current = yield* fileSystem.readFileString(updateMarkerPath).pipe(Effect.option);
      if (Option.isSome(current) && current.value === marker.value) {
        yield* fileSystem.remove(updateMarkerPath, { force: true }).pipe(Effect.ignore);
      }
    });
    // One wait at a time: each run's shutdown or readiness ends the previous run's wait.
    const updateMarkerWait = yield* FiberHandle.make<void>();

    // The main window loads during startup and reads the primary endpoint once; a Windows fallback
    // before the first readiness replaces the WSL endpoint it read.
    let primaryWasReady = false;
    let reloadMainOnReady = false;
    const reloadStaleMain = Effect.suspend(() => {
      primaryWasReady = true;
      if (!reloadMainOnReady) return Effect.void;
      reloadMainOnReady = false;
      return desktopWindow.runMainContentsCommand("reload");
    });

    // Persist fatal Windows fallbacks; transient transport failures must preserve the user's WSL preference.
    const handlePrimaryPreflightFailure = Effect.fn("desktop.backendPool.primaryPreflightFailed")(
      function* (failure: DesktopBackendManager.PreflightFailure) {
        const { reason, fatal } = failure;
        if (!primaryWasReady) reloadMainOnReady = true;
        if (!fatal) {
          yield* logBackendPoolWarning(
            "primary WSL preflight retry window exhausted; using Windows for this launch",
            { reason },
          );
          yield* electronDialog.showErrorBox(
            m(msg("WSL backend is still unavailable")),
            `${reason}\n\n${m(msg("T3 Code will use the Windows backend for this launch and retry WSL the next time the app starts."))}`,
          );
          yield* appSettings.useWindowsForLaunch;
          return true;
        }

        yield* logBackendPoolWarning("primary WSL preflight failed; falling back to Windows", {
          reason,
        });
        yield* electronDialog.showErrorBox(
          m(msg("WSL backend couldn't start")),
          `${reason}\n\n${m(msg("Falling back to the Windows backend so T3 Code can open. Re-enable the WSL backend from Settings > Sharing & access once the WSL distro is fixed."))}`,
        );
        // Clear wslOnly too so enabling WSL cannot restore a failed mode.
        // If this write fails, include the permanent fallback in the next settings save.
        yield* appSettings.applyWslWindowsFallback.pipe(
          Effect.catch((error) =>
            logBackendPoolWarning(
              "failed to persist Windows fallback after WSL preflight failure",
              {
                error: error.message,
              },
            ).pipe(Effect.andThen(appSettings.applyWslWindowsFallbackInMemory)),
          ),
        );
        return true;
      },
    );

    const handlePrimaryStateDirOwned = Effect.fn("desktop.backendPool.primaryStateDirOwned")(
      function* (
        run: Pick<DesktopBackendManager.DesktopBackendStartConfig, "runningDistro" | "wslT3Home">,
      ) {
        // A WSL primary owns the distro's home, so the desktop home's owner record says nothing about it.
        const owner =
          run.runningDistro === undefined
            ? yield* DesktopHomeOwner.readLiveHomeOwner().pipe(
                Effect.provideContext(homeOwnerContext),
              )
            : Option.none<DesktopHomeOwner.HomeOwner>();
        // Pre-0.1.0 services write serviceManaged without holding server-owner.sqlite; they need `t3 service uninstall`.
        const canOfferTurnOff =
          Option.isSome(owner) &&
          owner.value.serviceManaged === true &&
          (yield* DesktopHomeOwner.isHomeOwnershipLocked().pipe(
            Effect.provideContext(homeOwnerContext),
          ));
        if (canOfferTurnOff) {
          const mainWindow = yield* electronWindow.main;
          const promptOwner = Option.isSome(mainWindow)
            ? yield* electronWindow.reveal(mainWindow.value).pipe(
                Effect.as(mainWindow.value),
                Effect.catchDefect((defect) =>
                  logBackendPoolWarning(
                    "failed to reveal main window before service-owned home prompt",
                    { error: defect instanceof Error ? defect.message : String(defect) },
                  ).pipe(Effect.as(undefined)),
                ),
              )
            : undefined;
          const prompt = yield* electronDialog
            .showMessageBox(DesktopHomeOwner.serviceOwnedHomePrompt(), promptOwner)
            .pipe(
              Effect.catch((error) =>
                logBackendPoolWarning("failed to show service-owned home prompt", {
                  error: error.message,
                }).pipe(Effect.as(null)),
              ),
            );
          if (prompt !== null) {
            if (prompt.response !== DesktopHomeOwner.TURN_OFF_LOCAL_ENVIRONMENT_RESPONSE) {
              yield* electronApp.quit;
              return;
            }
            const disabled = yield* appSettings.setLocalEnvironmentEnabled(false).pipe(
              Effect.as(true),
              Effect.catch((error) =>
                logBackendPoolWarning("failed to disable local environment", {
                  error: error.message,
                }).pipe(Effect.as(false)),
              ),
            );
            if (disabled) {
              yield* detachSecondaryInstances();
              const reloaded = yield* desktopWindow.runMainContentsCommand("reload").pipe(
                Effect.as(true),
                Effect.catchDefect((defect) =>
                  logBackendPoolWarning(
                    "failed to reload main window after disabling local environment",
                    { error: defect instanceof Error ? defect.message : String(defect) },
                  ).pipe(Effect.as(false)),
                ),
              );
              if (reloaded) {
                const opened = yield* desktopWindow.createMainIfBackendReady.pipe(
                  Effect.as(true),
                  Effect.orDie,
                  Effect.catchDefect((defect) =>
                    logBackendPoolWarning(
                      "failed to open main window after disabling local environment",
                      { error: defect instanceof Error ? defect.message : String(defect) },
                    ).pipe(Effect.as(false)),
                  ),
                );
                if (opened || Option.isSome(yield* electronWindow.main)) {
                  yield* SubscriptionRef.set(primaryBackendStartup, { _tag: "Ready" });
                  return;
                }
              }
            }
          }
        }
        const message =
          run.runningDistro === undefined
            ? DesktopHomeOwner.homeOwnedMessage(owner, environment.baseDir)
            : DesktopHomeOwner.unknownHomeOwnerMessage(run.wslT3Home ?? null);
        yield* electronDialog.showErrorBox(m(msg("This T3 home is unavailable")), message);
        yield* electronApp.quit;
      },
    );

    const primary = yield* DesktopBackendManager.makeBackendInstance({
      id: DesktopBackendManager.PRIMARY_INSTANCE_ID,
      // Resolve lazily: startup loads persisted settings after pool initialization.
      label: configuration.resolvePrimaryLabel,
      configResolve: configuration.resolvePrimary,
      ...(recovery === undefined
        ? {}
        : {
            trackProcess: (pid) =>
              Effect.promise(() => recovery.track(pid)).pipe(
                Effect.map((forget) =>
                  forget === undefined ? Effect.void : Effect.promise(forget),
                ),
              ),
          }),
      // Absorb window errors so readiness can reset restartAttempt.
      onReady: (httpBaseUrl, pid) =>
        FiberHandle.run(updateMarkerWait, releaseUpdateMarker(httpBaseUrl, pid)).pipe(
          Effect.andThen(reloadStaleMain),
          Effect.andThen(desktopWindow.handleBackendReady(httpBaseUrl)),
          // Only once the main window exists, so the recovery window never closes into nothing.
          Effect.andThen(SubscriptionRef.set(primaryBackendStartup, { _tag: "Ready" })),
          Effect.catch((error) =>
            logBackendPoolWarning("failed to open main window after backend readiness", {
              error: error.message,
            }),
          ),
        ),
      onStartupFailure: (failure) =>
        SubscriptionRef.set(primaryBackendStartup, { _tag: "Failing", ...failure }),
      onMigrationProgress: (progress) => Ref.set(databaseMigrationProgress, progress),
      onShutdown: () =>
        FiberHandle.clear(updateMarkerWait).pipe(
          Effect.andThen(desktopWindow.handleBackendNotReady),
        ),
      onPreflightFailed: handlePrimaryPreflightFailure,
      onStateDirOwned: handlePrimaryStateDirOwned,
    });

    const instancesRef = yield* SynchronizedRef.make<
      ReadonlyMap<BackendInstanceId, RegisteredInstance>
    >(
      new Map([
        [
          DesktopBackendManager.PRIMARY_INSTANCE_ID,
          { _tag: "Active", instance: primary, scope: Option.none() },
        ],
      ]),
    );

    const closeRegisteredInstance = (
      id: BackendInstanceId,
      entry: ActiveRegisteredInstance,
      done: Deferred.Deferred<void>,
    ) => {
      const finish = SynchronizedRef.modifyEffect(instancesRef, (current) => {
        const closing = current.get(id);
        if (closing?._tag !== "Closing" || closing.done !== done) {
          return Effect.succeed([undefined, current] as const);
        }
        const next = new Map(current);
        next.delete(id);
        return Effect.succeed([
          undefined,
          next as ReadonlyMap<BackendInstanceId, RegisteredInstance>,
        ] as const);
      }).pipe(Effect.andThen(Deferred.succeed(done, undefined)), Effect.asVoid);

      return Option.match(entry.scope, {
        onNone: () => Effect.void,
        onSome: (scope) => Scope.close(scope, Exit.void).pipe(Effect.ignore),
      }).pipe(Effect.ensuring(finish));
    };

    const register: DesktopBackendPool["Service"]["register"] = (spec) =>
      Effect.suspend(() =>
        SynchronizedRef.modifyEffect(
          instancesRef,
          (
            current,
          ): Effect.Effect<
            readonly [RegisterAction, ReadonlyMap<BackendInstanceId, RegisteredInstance>],
            DesktopBackendPoolInstanceAlreadyRegisteredError
          > => {
            const existing = current.get(spec.id);
            if (existing?._tag === "Active") {
              return Effect.fail(
                new DesktopBackendPoolInstanceAlreadyRegisteredError({ id: spec.id }),
              );
            }
            if (existing?._tag === "Closing") {
              return Effect.succeed([
                { _tag: "Wait", done: existing.done } as const,
                current,
              ] as const);
            }
            return Effect.gen(function* () {
              // Provide the child Scope last so the captured pool Scope cannot shadow it and orphan stop/restart finalizers.
              const instanceScope = yield* Scope.fork(layerScope, "sequential");
              const instance = yield* DesktopBackendManager.makeBackendInstance(spec).pipe(
                Scope.provide(instanceScope),
                Effect.provide(factoryContext),
              );
              const next = new Map(current);
              next.set(spec.id, {
                _tag: "Active",
                instance,
                scope: Option.some(instanceScope),
              });
              return [
                { _tag: "Registered", instance } as const,
                next as ReadonlyMap<BackendInstanceId, RegisteredInstance>,
              ] as const;
            });
          },
        ).pipe(
          Effect.flatMap((result) =>
            result._tag === "Registered"
              ? Effect.succeed(result.instance)
              : Deferred.await(result.done).pipe(Effect.andThen(register(spec))),
          ),
        ),
      );

    const unregister: DesktopBackendPool["Service"]["unregister"] = Effect.fn(
      "DesktopBackendPool.unregister",
    )(function* (id) {
      if (id === DesktopBackendManager.PRIMARY_INSTANCE_ID) {
        return yield* new DesktopBackendPoolCannotUnregisterPrimaryError();
      }
      yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const done = yield* Deferred.make<void>();
          const action = yield* SynchronizedRef.modifyEffect(
            instancesRef,
            (
              current,
            ): Effect.Effect<
              readonly [UnregisterAction, ReadonlyMap<BackendInstanceId, RegisteredInstance>]
            > => {
              const entry = current.get(id);
              if (entry === undefined) {
                return Effect.succeed([{ _tag: "Absent" } as const, current] as const);
              }
              if (entry._tag === "Closing") {
                return Effect.succeed([
                  { _tag: "Wait", done: entry.done } as const,
                  current,
                ] as const);
              }
              const next = new Map(current);
              next.set(id, { _tag: "Closing", done });
              return Effect.succeed([
                { _tag: "Close", entry } as const,
                next as ReadonlyMap<BackendInstanceId, RegisteredInstance>,
              ] as const);
            },
          );

          if (action._tag === "Absent") return;
          if (action._tag === "Wait") {
            yield* restore(Deferred.await(action.done));
            return;
          }

          yield* closeRegisteredInstance(id, action.entry, done);
        }),
      );
    });

    const detachSecondaryInstances: () => Effect.Effect<void> = Effect.fn(
      "desktop.backendPool.detachSecondaryInstances",
    )(function* () {
      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const closing = yield* SynchronizedRef.modifyEffect(instancesRef, (current) =>
            Effect.gen(function* () {
              const detached: Array<{
                readonly id: BackendInstanceId;
                readonly entry: ActiveRegisteredInstance;
                readonly done: Deferred.Deferred<void>;
              }> = [];
              let next: Map<BackendInstanceId, RegisteredInstance> | undefined;
              for (const [id, entry] of current) {
                if (id === DesktopBackendManager.PRIMARY_INSTANCE_ID || entry._tag !== "Active") {
                  continue;
                }
                const done = yield* Deferred.make<void>();
                next ??= new Map(current);
                next.set(id, { _tag: "Closing", done });
                detached.push({ id, entry, done });
              }
              return [
                detached,
                (next ?? current) as ReadonlyMap<BackendInstanceId, RegisteredInstance>,
              ] as const;
            }),
          );
          yield* Effect.forEach(
            closing,
            ({ id, entry, done }) =>
              Effect.forkIn(closeRegisteredInstance(id, entry, done), layerScope, {
                startImmediately: true,
              }),
            { discard: true },
          );
        }),
      );
    });

    const awaitClosing: DesktopBackendPool["Service"]["awaitClosing"] = Effect.gen(function* () {
      while (true) {
        const pending = yield* SynchronizedRef.get(instancesRef).pipe(
          Effect.map((instances) =>
            Array.from(instances.values()).flatMap((entry) =>
              entry._tag === "Closing" ? [entry.done] : [],
            ),
          ),
        );
        if (pending.length === 0) return;
        yield* Effect.forEach(pending, Deferred.await, {
          concurrency: "unbounded",
          discard: true,
        });
      }
    }).pipe(Effect.withSpan("DesktopBackendPool.awaitClosing"));

    return DesktopBackendPool.of({
      get: Effect.fn("DesktopBackendPool.get")(function (id) {
        return SynchronizedRef.get(instancesRef).pipe(
          Effect.map((instances) => {
            const entry = instances.get(id);
            return entry?._tag === "Active" ? Option.some(entry.instance) : Option.none();
          }),
        );
      }),
      list: SynchronizedRef.get(instancesRef).pipe(
        Effect.map((instances) =>
          Array.from(instances.values()).flatMap((entry) =>
            entry._tag === "Active" ? [entry.instance] : [],
          ),
        ),
      ),
      primary: Effect.succeed(primary),
      register,
      unregister,
      awaitClosing,
    });
  }),
);

export const layerTest = (
  instances: readonly DesktopBackendInstance[],
): Layer.Layer<DesktopBackendPool> =>
  Layer.effect(
    DesktopBackendPool,
    Effect.gen(function* () {
      if (instances.length === 0) {
        return yield* Effect.die("DesktopBackendPool.layerTest requires at least one instance");
      }
      const byId = new Map<BackendInstanceId, DesktopBackendInstance>(
        instances.map((instance) => [instance.id, instance] as const),
      );
      const primary = instances[0]!;
      return DesktopBackendPool.of({
        get: Effect.fn("DesktopBackendPool.get")(function (id) {
          return Effect.succeed(Option.fromNullishOr(byId.get(id)));
        }),
        list: Effect.succeed(Array.from(byId.values())),
        primary: Effect.succeed(primary),
        register: Effect.fn("DesktopBackendPool.register")(function () {
          return Effect.die("DesktopBackendPool.layerTest does not support register");
        }),
        unregister: Effect.fn("DesktopBackendPool.unregister")(function () {
          return Effect.die("DesktopBackendPool.layerTest does not support unregister");
        }),
        awaitClosing: Effect.void,
      });
    }),
  );
