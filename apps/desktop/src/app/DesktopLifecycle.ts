// @effect-diagnostics nodeBuiltinImport:off - Probes read-only SQLite and runtime metadata before quitting on window-all-closed.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Mac from "effect/crypto/Mac";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import type * as Electron from "electron";
import { msg } from "gt-i18n";

import {
  DESKTOP_ACTIVE_RUNS_PATH,
  currentDesktopActiveRunsToken,
} from "@t3tools/shared/desktopBootstrapToken";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as DesktopAssets from "./DesktopAssets.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import { stopChildProcessesBeforeExit, stopZygotesBeforeExit } from "./DesktopExitChildren.ts";
import { makeComponentLogger } from "./DesktopObservability.ts";
import * as DesktopShutdown from "./DesktopShutdown.ts";
import type * as DesktopBackendManager from "../backend/DesktopBackendManager.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import { m } from "../i18n/messages.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronProtocol from "../electron/ElectronProtocol.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronTray from "../electron/ElectronTray.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopState from "./DesktopState.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";

export class DesktopLifecycleRelaunchError extends Schema.TaggedError<DesktopLifecycleRelaunchError>()(
  "DesktopLifecycleRelaunchError",
  {
    reason: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop relaunch failed for reason "${this.reason}".`;
  }
}

export type DesktopLifecycleRuntimeServices =
  | DesktopEnvironment.DesktopEnvironment
  | DesktopShutdown.DesktopShutdown
  | DesktopState.DesktopState
  | DesktopWindow.DesktopWindow
  | ElectronApp.ElectronApp
  | ElectronTheme.ElectronTheme;

type DesktopLifecycleRegistrationServices =
  | DesktopLifecycleRuntimeServices
  | ElectronWindow.ElectronWindow;

/**
 * @effect-expect-leaking DesktopEnvironment | DesktopShutdown | DesktopState | DesktopWindow | ElectronApp | ElectronTheme | ElectronWindow
 */
export class DesktopLifecycle extends Context.Service<
  DesktopLifecycle,
  {
    readonly relaunch: (
      reason: string,
    ) => Effect.Effect<void, never, DesktopLifecycleRuntimeServices>;
    readonly register: Effect.Effect<
      void,
      never,
      Scope.Scope | DesktopLifecycleRegistrationServices
    >;
  }
>()("@t3tools/desktop/app/DesktopLifecycle") {}

const {
  logInfo: logLifecycleInfo,
  logWarning: logLifecycleWarning,
  logError: logLifecycleError,
} = makeComponentLogger("desktop-lifecycle");

type ActiveRunsProbeResult = "active" | "idle" | "unknown";

function combineActiveRunsProbeResults(
  results: ReadonlyArray<ActiveRunsProbeResult>,
): ActiveRunsProbeResult {
  if (results.includes("active")) return "active";
  if (results.includes("unknown")) return "unknown";
  return "idle";
}

/**
 * Checks read-only whether the local SQLite database has active agent runs
 * (`preparing`, `starting`, or `running`). Distinguishes missing DB (`idle`) from
 * read/query errors (`unknown`) so transient SQLite failures never force a quit.
 */
function probeLocalAgentRuns(stateDir: string | undefined): ActiveRunsProbeResult {
  if (!stateDir) return "unknown";
  const dbPath = NodePath.join(stateDir, "statev2.sqlite");
  try {
    NodeFS.statSync(dbPath);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return "idle";
    }
    return "unknown";
  }
  try {
    const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout = 250");
      const row = db
        .prepare(
          // Exact partial-index predicate from RecoveryIndexes.ts so SQLite uses SEARCH instead of SCAN.
          "SELECT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting') AND status IN ('preparing', 'starting', 'running')) AS active",
        )
        .get() as { readonly active?: number } | undefined;
      if (row?.active === 1) return "active";
      if (row?.active === 0) return "idle";
      return "unknown";
    } finally {
      db.close();
    }
  } catch {
    return "unknown";
  }
}

/** True when an independent `t3 service` owns this T3 home, so quitting Desktop leaves agents running. */
function isServiceManagedHome(stateDir: string | undefined): boolean {
  if (!stateDir) return false;
  try {
    const raw = JSON.parse(
      NodeFS.readFileSync(NodePath.join(stateDir, "server-runtime.json"), "utf8"),
    ) as { readonly pid?: unknown; readonly serviceManaged?: unknown };
    if (
      raw.serviceManaged !== true ||
      typeof raw.pid !== "number" ||
      !Number.isInteger(raw.pid) ||
      raw.pid <= 0
    ) {
      return false;
    }
    try {
      process.kill(raw.pid, 0);
      return true;
    } catch (error) {
      return error instanceof Error && "code" in error && error.code === "EPERM";
    }
  } catch {
    return false;
  }
}

const ACTIVE_RUNS_PROBE_TIMEOUT = Duration.seconds(2);

const decodeActiveRunsResponse = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ active: Schema.Boolean })),
);

function probeLocalHomeActiveRuns(stateDir: string | undefined): ActiveRunsProbeResult {
  if (isServiceManagedHome(stateDir)) return "idle";
  return probeLocalAgentRuns(stateDir);
}

const probeManagedBackendActiveRuns = Effect.fn("desktop.lifecycle.probeManagedBackendActiveRuns")(
  function* (
    httpClient: HttpClient.HttpClient,
    mac: Mac.Mac["Service"],
    config: DesktopBackendManager.DesktopBackendStartConfig,
  ): Effect.fn.Return<ActiveRunsProbeResult> {
    const secret = config.bootstrap.desktopBootstrapSecret;
    if (!secret) return "unknown";
    const token = yield* currentDesktopActiveRunsToken(secret, yield* Clock.currentTimeMillis).pipe(
      Effect.provideService(Mac.Mac, mac),
    );
    const url = new URL(DESKTOP_ACTIVE_RUNS_PATH, config.httpBaseUrl).href;
    const request = HttpClientRequest.get(url).pipe(HttpClientRequest.bearerToken(token));
    return yield* httpClient.execute(request).pipe(
      Effect.flatMap((response) =>
        response.status === 200
          ? response.text.pipe(
              Effect.flatMap(decodeActiveRunsResponse),
              Effect.map((payload): ActiveRunsProbeResult => (payload.active ? "active" : "idle")),
            )
          : response.text.pipe(Effect.ignore, Effect.as<ActiveRunsProbeResult>("unknown")),
      ),
      Effect.timeoutOption(ACTIVE_RUNS_PROBE_TIMEOUT),
      Effect.map(Option.getOrElse((): ActiveRunsProbeResult => "unknown")),
      Effect.orElseSucceed((): ActiveRunsProbeResult => "unknown"),
    );
  },
);

const probeManagedBackendsActiveRuns = Effect.fn(
  "desktop.lifecycle.probeManagedBackendsActiveRuns",
)(function* (input: {
  readonly stateDir: string | undefined;
  readonly baseDir: string | undefined;
  readonly backendPool: Option.Option<DesktopBackendPool.DesktopBackendPool["Service"]>;
  readonly httpClient: Option.Option<HttpClient.HttpClient>;
  readonly mac: Option.Option<Mac.Mac["Service"]>;
}): Effect.fn.Return<ActiveRunsProbeResult> {
  if (Option.isNone(input.backendPool)) {
    return input.stateDir === undefined ? "idle" : probeLocalHomeActiveRuns(input.stateDir);
  }

  const instances = yield* input.backendPool.value.list;
  const results: Array<ActiveRunsProbeResult> = [];
  let hasHostHomeBackend = false;
  const separateHomeConfigs: Array<DesktopBackendManager.DesktopBackendStartConfig> = [];

  for (const instance of instances) {
    const [snapshot, configOption] = yield* Effect.all([instance.snapshot, instance.currentConfig]);
    if (!snapshot.ready && Option.isNone(snapshot.activePid)) continue;

    if (Option.isNone(configOption)) {
      results.push("unknown");
      continue;
    }

    const config = configOption.value;
    const usesHostHome =
      config.runningDistro === undefined &&
      (config.bootstrap.t3Home === undefined || config.bootstrap.t3Home === input.baseDir);
    if (usesHostHome) {
      hasHostHomeBackend = true;
      continue;
    }

    separateHomeConfigs.push(config);
  }

  if (separateHomeConfigs.length > 0) {
    if (hasHostHomeBackend && probeLocalHomeActiveRuns(input.stateDir) === "active") {
      return "active";
    }
    if (Option.isNone(input.httpClient) || Option.isNone(input.mac)) {
      results.push("unknown");
    } else {
      const httpClient = input.httpClient.value;
      const mac = input.mac.value;
      const remoteResults = yield* Effect.forEach(
        separateHomeConfigs,
        (config) => probeManagedBackendActiveRuns(httpClient, mac, config),
        { concurrency: "unbounded" },
      );
      results.push(...remoteResults);
    }
  }

  const combined = combineActiveRunsProbeResults(results);
  if (combined !== "idle" || !hasHostHomeBackend) {
    return combined;
  }

  // Re-probe local state after awaiting remote HTTP probes so runs started during the wait are not missed.
  return probeLocalHomeActiveRuns(input.stateDir);
});

function addScopedListener<Args extends ReadonlyArray<unknown>>(
  target: unknown,
  eventName: string,
  listener: (...args: Args) => void,
  options: { readonly prepend?: boolean } = {},
): Effect.Effect<void, never, Scope.Scope> {
  const eventTarget = target as {
    on: (eventName: string, listener: (...args: Array<unknown>) => void) => unknown;
    prependListener: (eventName: string, listener: (...args: Array<unknown>) => void) => unknown;
    removeListener: (eventName: string, listener: (...args: Array<unknown>) => void) => unknown;
  };
  const untypedListener = listener as unknown as (...args: Array<unknown>) => void;
  return Effect.acquireRelease(
    Effect.sync(() => {
      if (options.prepend) eventTarget.prependListener(eventName, untypedListener);
      else eventTarget.on(eventName, untypedListener);
    }),
    () =>
      Effect.sync(() => {
        eventTarget.removeListener(eventName, untypedListener);
      }),
  ).pipe(Effect.asVoid);
}

const requestDesktopShutdownAndWait = Effect.fn("desktop.lifecycle.requestShutdownAndWait")(
  function* (
    afterBoundsFlush: Effect.Effect<void> = Effect.void,
  ): Effect.fn.Return<void, never, DesktopShutdown.DesktopShutdown | DesktopWindow.DesktopWindow> {
    const shutdown = yield* DesktopShutdown.DesktopShutdown;
    const desktopWindow = yield* DesktopWindow.DesktopWindow;
    yield* desktopWindow.flushMainWindowBounds;
    yield* afterBoundsFlush;
    yield* shutdown.request;
    yield* shutdown.awaitComplete;
  },
);

interface QuitState {
  phase: "running" | "waiting" | "allowed";
  waitingSinceNanos: bigint;
}

// Longer than a backend's stop budget (SIGTERM, 5s grace, SIGKILL, 1s wait),
// so a double Cmd-Q at the start of a normal quit cannot cut the backend stop
// short and orphan it.
const SHUTDOWN_STALL_THRESHOLD = Duration.seconds(10);

const startWaitingForShutdown = Effect.fn("desktop.lifecycle.startWaitingForShutdown")(function* (
  quit: QuitState,
) {
  quit.phase = "waiting";
  quit.waitingSinceNanos = yield* Clock.monotonicTimeNanos;
});

// While a quit waits on shutdown, `quitting` makes activation open nothing. If
// that shutdown stalls, a repeated Quit or SIGTERM is the user's only way out
// short of SIGKILL.
const exitIfShutdownStalled = Effect.fn("desktop.lifecycle.exitIfShutdownStalled")(function* (
  quit: QuitState,
  source: string,
) {
  const pendingMs = Number(
    ((yield* Clock.monotonicTimeNanos) - quit.waitingSinceNanos) / 1_000_000n,
  );
  if (pendingMs < Duration.toMillis(SHUTDOWN_STALL_THRESHOLD)) {
    yield* logLifecycleInfo("quit already in progress", { source, pendingMs });
    return;
  }
  yield* logLifecycleError("desktop shutdown stalled; exiting without it", { source, pendingMs });
  const electronApp = yield* ElectronApp.ElectronApp;
  yield* electronApp.exit(0);
});

function handleBeforeQuit(
  event: Electron.Event,
  runEffect: <A, E>(
    effect: Effect.Effect<A, E, DesktopLifecycleRegistrationServices>,
  ) => Promise<A>,
  quit: QuitState,
): void {
  if (quit.phase === "allowed") {
    void runEffect(
      Effect.gen(function* () {
        const state = yield* DesktopState.DesktopState;
        yield* Ref.set(state.quitting, true);
        yield* logLifecycleInfo("before-quit received");
      }).pipe(Effect.withSpan("desktop.lifecycle.beforeQuit")),
    );
    return;
  }

  event.preventDefault();
  if (quit.phase === "waiting") {
    void runEffect(exitIfShutdownStalled(quit, "before-quit"));
    return;
  }
  void runEffect(
    Effect.gen(function* () {
      const state = yield* DesktopState.DesktopState;
      const electronWindow = yield* ElectronWindow.ElectronWindow;
      yield* startWaitingForShutdown(quit);
      yield* Ref.set(state.quitting, true);
      yield* logLifecycleInfo("before-quit received");
      yield* requestDesktopShutdownAndWait(
        electronWindow.destroyAll.pipe(
          Effect.catchCause((cause) =>
            logLifecycleError("failed to destroy windows before shutdown", { cause }),
          ),
        ),
      );
    }).pipe(Effect.withSpan("desktop.lifecycle.beforeQuit")),
  ).finally(() => {
    quit.phase = "allowed";
    void runEffect(
      Effect.gen(function* () {
        const electronApp = yield* ElectronApp.ElectronApp;
        yield* electronApp.quit;
      }).pipe(Effect.withSpan("desktop.lifecycle.quitAfterShutdown")),
    );
  });
}

function quitFromSignal(
  signal: "SIGINT" | "SIGTERM",
  runEffect: <A, E>(
    effect: Effect.Effect<A, E, DesktopLifecycleRegistrationServices>,
  ) => Promise<A>,
  quit: QuitState,
): void {
  if (quit.phase === "waiting") {
    void runEffect(exitIfShutdownStalled(quit, signal));
    return;
  }
  void runEffect(
    Effect.gen(function* () {
      yield* Effect.annotateCurrentSpan({ signal });
      const electronApp = yield* ElectronApp.ElectronApp;
      const state = yield* DesktopState.DesktopState;
      const wasQuitting = yield* Ref.getAndSet(state.quitting, true);
      if (wasQuitting) return;
      yield* startWaitingForShutdown(quit);
      yield* logLifecycleInfo("process signal received", { signal });
      yield* requestDesktopShutdownAndWait();
      quit.phase = "allowed";
      yield* electronApp.quit;
    }).pipe(Effect.withSpan("desktop.lifecycle.processSignal")),
  );
}

/** @public */
export const make = DesktopLifecycle.of({
  relaunch: Effect.fn("desktop.lifecycle.relaunch")(function* (reason) {
    const electronApp = yield* ElectronApp.ElectronApp;
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const state = yield* DesktopState.DesktopState;
    yield* logLifecycleInfo("desktop relaunch requested", { reason });
    yield* Effect.gen(function* () {
      yield* Effect.yieldNow;
      yield* Ref.set(state.quitting, true);
      yield* requestDesktopShutdownAndWait();
      if (environment.isDevelopment) {
        yield* electronApp.exit(75);
        return;
      }
      // Startup already acted on the app link that launched it; passing it on replays it.
      const appLinkPrefix = `${ElectronProtocol.getDesktopScheme(environment.isDevelopment)}:`;
      const args = yield* HostProcess.Arguments;
      yield* electronApp.relaunch({
        execPath: yield* HostProcess.ExecutablePath,
        args: args.slice(1).filter((arg) => !arg.toLowerCase().startsWith(appLinkPrefix)),
      });
      yield* electronApp.exit(0);
    }).pipe(
      Effect.catchCause((cause) => {
        const error = new DesktopLifecycleRelaunchError({ reason, cause });
        return logLifecycleError(error.message, { error });
      }),
      Effect.forkDetach,
      Effect.asVoid,
    );
  }),
  register: Effect.gen(function* () {
    const desktopWindow = yield* DesktopWindow.DesktopWindow;
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const electronApp = yield* ElectronApp.ElectronApp;
    const electronTheme = yield* ElectronTheme.ElectronTheme;
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const context = yield* Effect.context<DesktopLifecycleRegistrationServices>();
    const runEffect = Effect.runPromiseWith(context);
    const quit: QuitState = { phase: "running", waitingSinceNanos: 0n };
    let windowActivityGeneration = 0;
    const desktopAssets = yield* Effect.serviceOption(DesktopAssets.DesktopAssets);
    const electronTray = yield* Effect.serviceOption(ElectronTray.ElectronTray);
    const backendPool = yield* Effect.serviceOption(DesktopBackendPool.DesktopBackendPool);
    const httpClient = yield* Effect.serviceOption(HttpClient.HttpClient);
    const mac = yield* Effect.serviceOption(Mac.Mac);
    const destroyBackgroundTray = () => {
      if (Option.isNone(electronTray)) return;
      void runEffect(electronTray.value.destroy.pipe(Effect.ignore));
    };
    yield* electronTheme.onUpdated(() => {
      void runEffect(
        desktopWindow.syncAppearance.pipe(Effect.withSpan("desktop.lifecycle.themeUpdated")),
      );
    });
    yield* electronApp.onBeforeQuitForUpdate(() => {
      // Electron's updater owns the remaining quit/install/relaunch sequence.
      // Cancelling the following app "before-quit" event breaks that sequence,
      // most visibly on macOS where the native updater performs the relaunch.
      windowActivityGeneration += 1;
      destroyBackgroundTray();
      quit.phase = "allowed";
      // This event is synchronous and the updater's quit proceeds as soon as
      // the listener returns, so a forked destroyAll would race the quit
      // and windows could still be open when the process exits (visible on
      // macOS). Destroy them inline.
      Effect.runSyncWith(context)(
        electronWindow.destroyAll.pipe(
          Effect.andThen(logLifecycleInfo("allowing updater-controlled quit")),
          Effect.catchCause((cause) =>
            logLifecycleError("failed to destroy windows before updater quit", { cause }),
          ),
          Effect.withSpan("desktop.lifecycle.beforeQuitForUpdate"),
        ),
      );
    });
    const ensureBackgroundTray = Effect.fn("desktop.lifecycle.ensureBackgroundTray")(function* (
      generation: number,
    ) {
      if (Option.isNone(electronTray)) return;
      const state = yield* DesktopState.DesktopState;
      const iconPath = Option.isSome(desktopAssets)
        ? yield* desktopAssets.value.iconPaths.pipe(
            Effect.map((paths) =>
              Option.getOrUndefined(environment.platform === "win32" ? paths.ico : paths.png),
            ),
            Effect.orElseSucceed(() => undefined),
          )
        : undefined;
      if ((yield* Ref.get(state.quitting)) || generation !== windowActivityGeneration) {
        return;
      }
      const appName = environment.displayName ?? "T3 Code";
      yield* electronTray.value
        .show({
          iconPath,
          resizeForTaskbar: environment.platform !== "win32",
          tooltip: appName,
          menu: [
            {
              label: appName,
              click: () => {
                void runEffect(desktopWindow.activate.pipe(Effect.ignore));
              },
            },
            { type: "separator" },
            {
              label: m(msg`Quit ${{ appName }}`),
              click: () => {
                destroyBackgroundTray();
                void runEffect(electronApp.quit);
              },
            },
          ],
          onClick: () => {
            void runEffect(desktopWindow.activate.pipe(Effect.ignore));
          },
        })
        .pipe(
          Effect.catchCause((cause) =>
            logLifecycleWarning(
              "could not create background tray icon; restoring main window to keep active runs reachable",
              { cause },
            ).pipe(
              Effect.andThen(
                Effect.gen(function* () {
                  if ((yield* Ref.get(state.quitting)) || generation !== windowActivityGeneration) {
                    return;
                  }
                  yield* desktopWindow.activate.pipe(Effect.ignore);
                }),
              ),
            ),
          ),
        );
    });
    yield* Effect.addFinalizer(() =>
      Option.isSome(electronTray) ? electronTray.value.destroy.pipe(Effect.ignore) : Effect.void,
    );

    yield* electronApp.on("browser-window-created", () => {
      windowActivityGeneration += 1;
      destroyBackgroundTray();
    });
    yield* electronApp.on("before-quit", (event: Electron.Event) => {
      windowActivityGeneration += 1;
      destroyBackgroundTray();
      handleBeforeQuit(event, runEffect, quit);
    });
    yield* electronApp.on("activate", () => {
      void runEffect(
        Effect.gen(function* () {
          const state = yield* DesktopState.DesktopState;
          if (yield* Ref.get(state.quitting)) return;
          yield* desktopWindow.activate;
        }).pipe(Effect.withSpan("desktop.lifecycle.activate")),
      );
    });
    yield* electronApp.on("window-all-closed", () => {
      const generation = ++windowActivityGeneration;
      void runEffect(
        Effect.gen(function* () {
          const app = yield* ElectronApp.ElectronApp;
          const state = yield* DesktopState.DesktopState;
          if (environment.platform === "darwin" || (yield* Ref.get(state.quitting))) {
            return;
          }
          const probeResult = yield* probeManagedBackendsActiveRuns({
            stateDir: environment.stateDir,
            baseDir: environment.baseDir,
            backendPool,
            httpClient,
            mac,
          });
          if ((yield* Ref.get(state.quitting)) || generation !== windowActivityGeneration) {
            return;
          }
          if (probeResult !== "idle") {
            yield* logLifecycleInfo(
              probeResult === "active"
                ? "keeping desktop backend alive in background for active agent runs"
                : "keeping desktop backend alive in background because active agent runs could not be confirmed idle",
            );
            yield* ensureBackgroundTray(generation);
            return;
          }
          yield* app.quit;
        }).pipe(Effect.withSpan("desktop.lifecycle.windowAllClosed")),
      );
    });

    // Electron can exit without before-quit, e.g. when the X11/Wayland connection drops.
    // Children (the backend too) get SIGTERM while main still holds an AppImage mount open.
    // Prepended so the record is buffered before the trace sink's own exit flush runs.
    yield* addScopedListener(
      process,
      "exit",
      (exitCode: number) => {
        Effect.runSyncWith(context)(
          Effect.gen(function* () {
            const shutdown = yield* DesktopShutdown.DesktopShutdown;
            // "allowed" without a finished shutdown is the updater's quit; its relaunched app is a child.
            if (quit.phase === "allowed" || (yield* shutdown.isComplete)) return;
            const attributes = { exitCode, quitPhase: quit.phase };
            yield* Effect.gen(function* () {
              yield* logLifecycleError(
                "desktop main process exiting before shutdown completed",
                attributes,
              );
              if (environment.platform !== "linux") return;
              const killed = stopChildProcessesBeforeExit(process.pid);
              yield* Effect.annotateCurrentSpan({ killedChildPids: killed });
            }).pipe(Effect.withSpan("desktop.lifecycle.exit", { attributes }));
          }),
        );
      },
      { prepend: true },
    );

    if (environment.platform !== "win32") {
      yield* addScopedListener(process, "SIGINT", () => {
        quitFromSignal("SIGINT", runEffect, quit);
      });
      yield* addScopedListener(process, "SIGTERM", () => {
        quitFromSignal("SIGTERM", runEffect, quit);
      });
    }

    // Unscoped: the app scope closes before Electron exits, and every exit path must run this.
    if (environment.platform === "linux" && Option.isSome(environment.appImagePath)) {
      yield* Effect.sync(() => {
        process.once("exit", () => stopZygotesBeforeExit(process.pid));
      });
    }
  }).pipe(Effect.withSpan("desktop.lifecycle.register")),
});

export const layer = Layer.succeed(DesktopLifecycle, make);
