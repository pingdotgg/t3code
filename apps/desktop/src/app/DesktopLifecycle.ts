import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import type * as Electron from "electron";

import * as HostProcess from "@t3tools/shared/HostProcess";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import { stopChildProcessesBeforeExit, stopZygotesBeforeExit } from "./DesktopExitChildren.ts";
import { makeComponentLogger } from "./DesktopObservability.ts";
import * as DesktopShutdown from "./DesktopShutdown.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as ElectronProtocol from "../electron/ElectronProtocol.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopState from "./DesktopState.ts";
import * as DesktopQuitUi from "../window/DesktopQuitUi.ts";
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
  | DesktopQuitUi.DesktopQuitUi
  | ElectronPowerMonitor.ElectronPowerMonitor
  | ElectronWindow.ElectronWindow;

/**
 * @effect-expect-leaking DesktopEnvironment | DesktopQuitUi | DesktopShutdown | DesktopState | DesktopWindow | ElectronApp | ElectronPowerMonitor | ElectronTheme | ElectronWindow
 */
export class DesktopLifecycle extends Context.Service<
  DesktopLifecycle,
  {
    readonly relaunch: (
      reason: string,
      channelSwitch?: {
        readonly execPath: string;
        /** Shown before exiting when the switch cannot finish; the user reopens the target. */
        readonly reportFailure: Effect.Effect<void>;
      },
    ) => Effect.Effect<void, never, DesktopLifecycleRuntimeServices>;
    readonly register: (
      isInstallActive: Effect.Effect<boolean>,
    ) => Effect.Effect<void, never, Scope.Scope | DesktopLifecycleRegistrationServices>;
  }
>()("@t3tools/desktop/app/DesktopLifecycle") {}

const { logInfo: logLifecycleInfo, logError: logLifecycleError } =
  makeComponentLogger("desktop-lifecycle");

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
  /**
   * `counting`: a quit request looks for working agents, and another one changes nothing.
   * `asking`: the dialog about them is open. `background`: the app is hidden behind its tray icon
   * until they finish. A quit request in either of those stops the agents.
   */
  phase: "running" | "counting" | "asking" | "background" | "waiting" | "allowed";
  waitingSinceNanos: bigint;
  /** Shown from the choice to finish in the background until the app opens again or exits. */
  tray?: DesktopQuitUi.BackgroundTray;
}

const removeTray = (quit: QuitState) => {
  quit.tray?.remove();
  delete quit.tray;
};

const AGENT_WORK_INTERVAL = Duration.seconds(5);
// A delegated agent's result starts its parent again a moment later, so one idle answer is not the end.
const IDLE_ANSWERS_BEFORE_QUIT = 2;
// A backend that restarts resumes its threads. One silent for five minutes is not coming back.
const MISSED_ANSWERS_BEFORE_IDLE = 60;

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

type RunEffect = <A, E>(
  effect: Effect.Effect<A, E, DesktopLifecycleRegistrationServices>,
) => Promise<A>;

const readAgentWork = Effect.gen(function* () {
  const state = yield* DesktopState.DesktopState;
  return yield* Effect.flatten(Ref.get(state.agentWork));
});

/**
 * Waits until no agent works and returns how many threads wait on a person instead. Returns none
 * once the tray icon is gone, because the app opened again or is exiting.
 */
const waitForAgents = Effect.fn("desktop.lifecycle.waitForAgents")(function* (
  quit: QuitState,
  tray: DesktopQuitUi.BackgroundTray,
) {
  const state = yield* DesktopState.DesktopState;
  let idleAnswers = 0;
  let missedAnswers = 0;
  while (true) {
    yield* Effect.sleep(AGENT_WORK_INTERVAL);
    const { working, needsInput, complete } = yield* readAgentWork;
    if (quit.tray !== tray) return Option.none<number>();
    if (working > 0) tray.setAgents(working);
    missedAnswers = complete ? 0 : missedAnswers + 1;
    const idle =
      working === 0 &&
      (complete || missedAnswers >= MISSED_ANSWERS_BEFORE_IDLE) &&
      // An update stops the backends and owns the exit.
      !(yield* Ref.get(state.quitting));
    idleAnswers = idle ? idleAnswers + 1 : 0;
    if (idleAnswers === IDLE_ANSWERS_BEFORE_QUIT) return Option.some(needsInput);
  }
});

function handleBeforeQuit(
  event: Electron.Event,
  runEffect: RunEffect,
  quit: QuitState,
  isInstallActive: () => boolean,
  askAboutAgents: () => void,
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
  if (isInstallActive()) {
    void runEffect(
      logLifecycleInfo("ignoring before-quit while update install is active").pipe(
        Effect.withSpan("desktop.lifecycle.beforeQuit"),
      ),
    );
    return;
  }
  if (quit.phase === "running") askAboutAgents();
  else if (quit.phase !== "counting") stopAndQuit(runEffect, quit);
}

function stopAndQuit(runEffect: RunEffect, quit: QuitState): void {
  removeTray(quit);
  void runEffect(
    Effect.gen(function* () {
      const state = yield* DesktopState.DesktopState;
      const electronWindow = yield* ElectronWindow.ElectronWindow;
      yield* startWaitingForShutdown(quit);
      const wasQuitting = yield* Ref.getAndSet(state.quitting, true);
      if (!wasQuitting) yield* Ref.set(state.quitClosedWindows, true);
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

const make = (quit: QuitState): DesktopLifecycle["Service"] => ({
  relaunch: Effect.fn("desktop.lifecycle.relaunch")(function* (reason, channelSwitch) {
    const electronApp = yield* ElectronApp.ElectronApp;
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const state = yield* DesktopState.DesktopState;
    yield* logLifecycleInfo("desktop relaunch requested", { reason });
    yield* Effect.gen(function* () {
      yield* Effect.yieldNow;
      if (!channelSwitch && quit.phase !== "waiting" && quit.phase !== "allowed") {
        yield* startWaitingForShutdown(quit);
      }
      yield* Ref.set(state.quitting, true);
      removeTray(quit);
      const shutdown = requestDesktopShutdownAndWait();
      yield* channelSwitch ? shutdown.pipe(Effect.timeout(SHUTDOWN_STALL_THRESHOLD)) : shutdown;
      if (environment.isDevelopment && !channelSwitch) {
        yield* electronApp.exit(75);
        return;
      }
      // Startup already acted on the app link that launched it; passing it on replays it.
      const appLinkPrefix = `${ElectronProtocol.getDesktopScheme(environment.isDevelopment)}:`;
      const args = yield* HostProcess.Arguments;
      yield* electronApp.relaunch({
        execPath: channelSwitch?.execPath ?? (yield* HostProcess.ExecutablePath),
        args: channelSwitch
          ? []
          : args.slice(1).filter((arg) => !arg.toLowerCase().startsWith(appLinkPrefix)),
      });
      yield* electronApp.exit(0);
    }).pipe(
      Effect.catchCause((cause) => {
        const error = new DesktopLifecycleRelaunchError({ reason, cause });
        const logged = logLifecycleError(error.message, { error });
        if (!channelSwitch) return logged;
        // Teardown may already have stopped the backend. Release the profile even if the dialog fails.
        return logged.pipe(
          Effect.andThen(channelSwitch.reportFailure),
          Effect.ensuring(electronApp.exit(1)),
        );
      }),
      Effect.forkDetach,
      Effect.asVoid,
    );
  }),
  register: Effect.fn("desktop.lifecycle.register")(function* (isInstallActive) {
    const desktopWindow = yield* DesktopWindow.DesktopWindow;
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const electronApp = yield* ElectronApp.ElectronApp;
    const electronTheme = yield* ElectronTheme.ElectronTheme;
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const powerMonitor = yield* ElectronPowerMonitor.ElectronPowerMonitor;
    const quitUi = yield* DesktopQuitUi.DesktopQuitUi;
    const state = yield* DesktopState.DesktopState;
    const context = yield* Effect.context<DesktopLifecycleRegistrationServices>();
    const runEffect = Effect.runPromiseWith(context);

    const returnToRunning = Effect.suspend(() => {
      quit.phase = "running";
      return Ref.set(state.quitPending, false);
    });
    const leaveBackground = Effect.suspend(() => {
      const { tray } = quit;
      if (tray === undefined) return Effect.void;
      removeTray(quit);
      tray.restoreWindows();
      return returnToRunning;
    });
    const open = leaveBackground.pipe(
      Effect.andThen(desktopWindow.activate),
      Effect.withSpan("desktop.lifecycle.openFromTray"),
    );

    const finishInBackground = Effect.fn("desktop.lifecycle.finishInBackground")(function* (
      agents: number,
    ) {
      const tray = yield* quitUi.showTray({
        agents,
        open: () => void runEffect(open),
        stop: () => void runEffect(electronApp.quit),
      });
      quit.tray = tray;
      yield* tray.hideWindows;
      if (quit.tray !== tray) return;
      quit.phase = "background";
      yield* logLifecycleInfo("finishing in the background", { agents });
      void runEffect(
        Effect.gen(function* () {
          const needsInput = yield* waitForAgents(quit, tray);
          if (Option.isNone(needsInput)) return;
          yield* quitUi.notifyFinished(needsInput.value);
          if (quit.tray === tray) yield* electronApp.quit;
        }),
      );
    });

    const askAboutAgents = Effect.gen(function* () {
      // A failed start or an update already decided to exit.
      const exiting = yield* Ref.get(state.quitting);
      const agents = exiting ? 0 : (yield* readAgentWork).working;
      const onOpen = () => {
        if (quit.phase !== "counting" || Ref.getUnsafe(state.quitting)) return false;
        quit.phase = "asking";
        return true;
      };
      const answer = agents === 0 ? "stop" : yield* quitUi.ask(agents, onOpen);
      // Another quit request, a signal or an update took over meanwhile.
      if (quit.phase !== "counting" && quit.phase !== "asking") return;
      if (answer === "stop") {
        if (exiting || !(yield* Ref.get(state.quitting))) return stopAndQuit(runEffect, quit);
        // An update or a failed start began meanwhile. Decide again, because an install can own the exit.
        yield* returnToRunning;
        return yield* electronApp.quit;
      }
      if (answer === "background") {
        const hidden = yield* finishInBackground(agents).pipe(
          Effect.as(true),
          Effect.catchTags({
            DesktopTrayError: (error) =>
              logLifecycleError("could not finish in the background", { error }).pipe(
                Effect.as(false),
              ),
          }),
        );
        // Without a tray icon the app stays open, so the agents still finish.
        if (hidden) return;
      }
      yield* returnToRunning;
      // Elsewhere an app with no window has no way back.
      if (environment.platform !== "darwin") yield* desktopWindow.activate;
    }).pipe(
      Effect.catchCause((cause) =>
        logLifecycleError("could not ask about working agents", { cause }).pipe(
          Effect.andThen(
            Effect.sync(() => {
              if (quit.phase === "counting" || quit.phase === "asking") {
                stopAndQuit(runEffect, quit);
              }
            }),
          ),
        ),
      ),
      Effect.withSpan("desktop.lifecycle.askAboutAgents"),
    );
    yield* electronTheme.onUpdated(() => {
      void runEffect(
        desktopWindow.syncAppearance.pipe(Effect.withSpan("desktop.lifecycle.themeUpdated")),
      );
    });
    yield* electronApp.onBeforeQuitForUpdate(() => {
      // Electron's updater owns the remaining quit/install/relaunch sequence.
      // Cancelling the following app "before-quit" event breaks that sequence,
      // most visibly on macOS where the native updater performs the relaunch.
      quit.phase = "allowed";
      removeTray(quit);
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
    yield* electronApp.on("before-quit", (event: Electron.Event) => {
      // Linux runs dpkg asynchronously. On macOS and Windows, hold-to-quit has already hidden the windows.
      handleBeforeQuit(
        event,
        runEffect,
        quit,
        () => environment.platform === "linux" && Effect.runSyncWith(context)(isInstallActive),
        () => {
          quit.phase = "counting";
          void runEffect(Ref.set(state.quitPending, true).pipe(Effect.andThen(askAboutAgents)));
        },
      );
    });
    // However a window comes back (a link, a notification, a second launch), the app must not quit under it.
    yield* electronApp.on(
      "browser-window-created",
      (_event: Electron.Event, window: Electron.BrowserWindow) => {
        window.on("show", () => {
          // A window that leaves full screen to be hidden reports being shown, too.
          if (quit.phase === "background" && window.isVisible()) void runEffect(leaveBackground);
        });
      },
    );
    if (environment.platform === "darwin") {
      // macOS cancels a logout or shutdown that an app holds up. Linux sends SIGTERM and Windows
      // sends no quit request, so neither one asks.
      yield* powerMonitor.onSimpleEvent("shutdown", () => {
        if (quit.phase !== "waiting" && quit.phase !== "allowed") stopAndQuit(runEffect, quit);
      });
    }
    yield* electronApp.on("second-instance", () => void runEffect(leaveBackground));
    yield* electronApp.on("activate", () => {
      void runEffect(
        Effect.gen(function* () {
          if (yield* Ref.get(state.quitting)) return;
          yield* leaveBackground;
          yield* desktopWindow.activate;
        }).pipe(Effect.withSpan("desktop.lifecycle.activate")),
      );
    });
    yield* electronApp.on("window-all-closed", () => {
      void runEffect(
        Effect.gen(function* () {
          if (
            environment.platform !== "darwin" &&
            // The quit dialog can be the last window.
            quit.phase === "running" &&
            !(yield* Ref.get(state.quitting))
          ) {
            yield* electronApp.quit;
          }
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
      // While it starts, Electron puts its own signal handlers over Node's. Those request a normal
      // quit, which asks about working agents. Node installs its handler again for a first listener.
      yield* electronApp.whenReady.pipe(
        Effect.andThen(
          Effect.forEach(
            ["SIGHUP", "SIGINT", "SIGTERM"] as const,
            (signal) =>
              Effect.sync(() => process.removeAllListeners(signal)).pipe(
                Effect.andThen(
                  addScopedListener(process, signal, () => {
                    void runEffect(logLifecycleInfo("process signal received", { signal }));
                    if (quit.phase === "waiting") {
                      void runEffect(exitIfShutdownStalled(quit, signal));
                      return;
                    }
                    // An update install owns the exit.
                    if (!Ref.getUnsafe(state.quitting)) stopAndQuit(runEffect, quit);
                  }),
                ),
              ),
            { discard: true },
          ),
        ),
        Effect.ignore,
        Effect.forkScoped,
      );
    }

    // Unscoped: the app scope closes before Electron exits, and every exit path must run this.
    if (environment.platform === "linux" && Option.isSome(environment.appImagePath)) {
      yield* Effect.sync(() => {
        process.once("exit", () => stopZygotesBeforeExit(process.pid));
      });
    }
  }),
});

export const layer = Layer.sync(DesktopLifecycle, () =>
  make({ phase: "running", waitingSinceNanos: 0n }),
);
