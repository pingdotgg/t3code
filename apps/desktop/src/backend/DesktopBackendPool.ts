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
import * as DesktopOrphanedBackend from "./DesktopOrphanedBackend.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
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
import * as ElectronShell from "../electron/ElectronShell.ts";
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
            m(msg("WSL isn't available")),
            m(
              msg(
                "Cue couldn't start in WSL ({reason}), so it's running on Windows for this launch. It tries WSL again the next time the app starts.",
              ),
              { reason },
            ),
          );
          yield* appSettings.useWindowsForLaunch;
          return true;
        }

        yield* logBackendPoolWarning("primary WSL preflight failed; falling back to Windows", {
          reason,
        });
        yield* electronDialog.showErrorBox(
          m(msg("WSL isn't available")),
          m(
            msg(
              "Cue couldn't start in WSL ({reason}), so it's running on Windows for now. Fix WSL, then turn it back on in Settings > Sharing & access.",
            ),
            { reason },
          ),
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

    // A forced quit can leave this app's own server running, holding the data
    // folder. Offer to stop exactly that process; anything else (the background
    // service, another copy) only gets an explanation.
    const handlePrimaryStateDirOwned = Effect.fn("DesktopBackendPool.handlePrimaryStateDirOwned")(
      function* (
        run: Pick<DesktopBackendManager.DesktopBackendStartConfig, "runningDistro" | "wslT3Home">,
      ) {
        // A WSL primary owns the distro's home, so the desktop home's owner record says nothing about it.
        if (run.runningDistro !== undefined) {
          yield* electronDialog.showErrorBox(
            m(msg("This Cue home is unavailable")),
            DesktopHomeOwner.unknownHomeOwnerMessage(run.wslT3Home ?? null),
          );
          return yield* electronApp.quit;
        }
        const orphanPid = yield* DesktopOrphanedBackend.findOrphanedBackend(
          environment.stateDir,
          process.execPath,
        );
        if (orphanPid === null) {
          const owner = yield* DesktopHomeOwner.readLiveHomeOwner().pipe(
            Effect.provideContext(homeOwnerContext),
          );
          yield* electronDialog.showErrorBox(
            m(msg("This Cue home is unavailable")),
            DesktopHomeOwner.homeOwnedMessage(owner, environment.baseDir),
          );
          return yield* electronApp.quit;
        }
        const { response } = yield* electronDialog
          .showMessageBox({
            type: "warning",
            title: "Cue is still running in the background",
            message: "Cue is still running in the background",
            detail:
              "A previous Cue session did not shut down and is still using your data. Choose Quit it and reopen to stop it and start normally.",
            buttons: ["Quit it and reopen", "Quit"],
            defaultId: 0,
            cancelId: 1,
          })
          .pipe(Effect.orElseSucceed(() => ({ response: 1, checkboxChecked: false })));
        if (response !== 0) return yield* electronApp.quit;
        const stopped = yield* DesktopOrphanedBackend.stopOrphanedBackend(orphanPid);
        if (!stopped) {
          yield* logBackendPoolWarning("leftover backend did not stop", { pid: orphanPid });
          yield* electronDialog.showErrorBox(
            "Cue couldn't stop the previous session",
            `The previous session (process ${orphanPid}) is still running. Restart your computer, then open Cue again.`,
          );
          return yield* electronApp.quit;
        }
        yield* electronApp.relaunch({});
        yield* electronApp.exit(0);
      },
    );

    // While the server is down the window can't show anything, so a crash loop
    // is reported natively, once per loop.
    const handlePrimaryRestartLoop = Effect.fn("DesktopBackendPool.handlePrimaryRestartLoop")(
      function* (input: { readonly attempts: number; readonly reason: string }) {
        const environment = yield* Effect.serviceOption(DesktopEnvironment.DesktopEnvironment);
        const shell = yield* Effect.serviceOption(ElectronShell.ElectronShell);
        const logDir = Option.isSome(environment) ? environment.value.logDir : null;
        const diagnostics = [
          `Cue ${yield* HostProcess.Platform} ${yield* HostProcess.Architecture}`,
          `Restarts: ${input.attempts}`,
          `Last exit: ${input.reason}`,
          ...(logDir === null ? [] : [`Logs: ${logDir}`]),
        ].join("\n");
        const { response } = yield* electronDialog
          .showMessageBox({
            type: "error",
            title: "Cue stopped working",
            message: "Cue stopped working",
            detail: `The part of Cue that runs your agents stopped and is restarting. If this keeps happening, restart the app or contact us with the diagnostics.\n\nDetails: ${input.reason}`,
            buttons: ["Restart Cue", "Copy diagnostics", "Keep waiting"],
            defaultId: 0,
            cancelId: 2,
          })
          .pipe(Effect.orElseSucceed(() => ({ response: 2, checkboxChecked: false })));
        if (response === 0) {
          yield* electronApp.relaunch({});
          yield* electronApp.exit(0);
        } else if (response === 1 && Option.isSome(shell)) {
          yield* shell.value.copyText(diagnostics);
        }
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
            }).pipe(
              // Without a window the app looks like it never opened.
              Effect.andThen(
                electronDialog.showErrorBox(
                  "Cue couldn't open its window",
                  "Cue started but couldn't open its window. Quit and open it again, and contact us if this keeps happening.",
                ),
              ),
            ),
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
      onRestartLoop: handlePrimaryRestartLoop,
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
            return Effect.succeed([{ _tag: "Wait", done: entry.done } as const, current] as const);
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
        yield* Deferred.await(action.done);
        return;
      }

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
      yield* Option.match(action.entry.scope, {
        onNone: () => Effect.void,
        onSome: (scope) => Scope.close(scope, Exit.void).pipe(Effect.ignore),
      }).pipe(Effect.ensuring(finish));
    });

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
      });
    }),
  );
