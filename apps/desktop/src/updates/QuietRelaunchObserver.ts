import {
  type DesktopQuietRelaunchStatus,
  type DesktopQuietRestartBlocker,
  type DesktopTelemetryQuietRestartProbeResult,
  type DesktopUpdateAutomationMode,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberHandle from "effect/FiberHandle";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopSshEnvironment from "../ssh/DesktopSshEnvironment.ts";
import * as DesktopTelemetryPublisher from "../telemetry/DesktopTelemetryPublisher.ts";
import * as DesktopUpdates from "./DesktopUpdates.ts";

const { logInfo } = DesktopObservability.makeComponentLogger("quiet-relaunch");

const OCCLUDED_SETTLE_DELAY = Duration.seconds(60);
const LOCKED_SETTLE_DELAY = Duration.seconds(10);
const PROBE_RESPONSE_TIMEOUT = Duration.seconds(5);
const SSH_TUNNEL_RECHECK_INTERVAL = Duration.seconds(5);
// The server's idle message is the fast path. This fallback covers work that ends without one,
// such as a backend that restarted after refusing.
const WORK_RECHECK_INTERVAL = Duration.minutes(5);

export interface QuietRelaunchPlanInput {
  readonly occluded: boolean;
  readonly activeTunnelCount: number;
  readonly serverDecision: Option.Option<DesktopTelemetryQuietRestartProbeResult>;
  readonly hasLocalBackend: boolean;
  /**
   * Running pooled backends other than the probed primary (such as a WSL instance). They have no
   * quiet-restart probe channel, so their idleness cannot be confirmed.
   */
  readonly unprobedBackendCount?: number;
}

export type QuietRelaunchPlan =
  | { readonly kind: "install" }
  | {
      readonly kind: "defer";
      readonly blockers: ReadonlyArray<DesktopQuietRestartBlocker>;
    };

function settleDelayForState(screenLocked: boolean): Duration.Duration {
  return screenLocked ? LOCKED_SETTLE_DELAY : OCCLUDED_SETTLE_DELAY;
}

/**
 * Combines local window occlusion, local SSH tunnel activity, and the server's atomic
 * QuietRestartGate verdict into an install or a deferral with its blockers.
 */
export function resolveDesktopQuietRelaunchPlan(input: QuietRelaunchPlanInput): QuietRelaunchPlan {
  if (!input.occluded) {
    return { kind: "defer", blockers: ["window_visible"] };
  }

  const tunnelBlockers: DesktopQuietRestartBlocker[] =
    input.activeTunnelCount > 0 ? ["ssh_tunnel"] : [];

  // An install stops every pooled backend. A running backend the probe cannot reach may be busy,
  // so defer rather than assume it is idle.
  if ((input.unprobedBackendCount ?? 0) > 0) {
    return { kind: "defer", blockers: [...tunnelBlockers, "active_run"] };
  }

  if (!input.hasLocalBackend) {
    return tunnelBlockers.length === 0
      ? { kind: "install" }
      : { kind: "defer", blockers: tunnelBlockers };
  }

  if (Option.isNone(input.serverDecision)) {
    return {
      kind: "defer",
      blockers: tunnelBlockers.length > 0 ? tunnelBlockers : ["active_run"],
    };
  }

  const server = input.serverDecision.value;
  if (server.admitted && tunnelBlockers.length === 0) {
    return { kind: "install" };
  }

  return {
    kind: "defer",
    blockers: [...server.blockers, ...tunnelBlockers.filter((b) => !server.blockers.includes(b))],
  };
}

export interface QuietRelaunchControllerDeps {
  readonly settleDelay?: (screenLocked: boolean) => Duration.Duration;
  readonly isOccluded: Effect.Effect<boolean>;
  readonly isScreenLocked: Effect.Effect<boolean>;
  readonly getActiveTunnelCount: Effect.Effect<number>;
  readonly hasLocalBackend: Effect.Effect<boolean>;
  readonly getUnprobedBackendCount?: Effect.Effect<number>;
  readonly getAutomationMode: Effect.Effect<DesktopUpdateAutomationMode>;
  readonly getDownloadedVersion: Effect.Effect<string | null>;
  readonly isManualArmed: Effect.Effect<boolean>;
  readonly probeServer: (
    requestId: string,
  ) => Effect.Effect<Option.Option<DesktopTelemetryQuietRestartProbeResult>>;
  readonly releaseServerLease: (requestId: string) => Effect.Effect<void>;
  readonly executeQuietInstall: (expectedVersion: string) => Effect.Effect<boolean>;
  readonly publishStatus: (
    status: Omit<DesktopQuietRelaunchStatus, "supported">,
  ) => Effect.Effect<void>;
}

export interface QuietRelaunchController {
  readonly evaluate: Effect.Effect<void>;
  readonly scheduleCheck: Effect.Effect<void>;
  readonly handleVisibilityChanged: Effect.Effect<void>;
  /** The server says the work behind a refused probe has ended. */
  readonly handleServerIdle: Effect.Effect<void>;
}

/**
 * Pure Effect controller for quiet relaunch scheduling.
 * Separated from Electron window wiring so every timing and multi-machine edge case is unit-tested with TestClock.
 */
export const makeQuietRelaunchController = Effect.fn("desktop.quietRelaunch.makeController")(
  function* (
    deps: QuietRelaunchControllerDeps,
  ): Effect.fn.Return<QuietRelaunchController, never, Scope.Scope> {
    const settleHandle = yield* FiberHandle.make<void>();
    const recheckHandle = yield* FiberHandle.make<void>();
    const settleDelay = deps.settleDelay ?? settleDelayForState;
    const probeCounter = yield* Ref.make(0);

    const evaluate: Effect.Effect<void> = Effect.gen(function* () {
      const [automation, downloadedVersion, manualArmed, occluded] = yield* Effect.all(
        [deps.getAutomationMode, deps.getDownloadedVersion, deps.isManualArmed, deps.isOccluded],
        { concurrency: "unbounded" },
      );

      const armed =
        downloadedVersion !== null && (automation === "install-when-idle" || manualArmed);

      if (!armed || downloadedVersion === null) {
        yield* FiberHandle.clear(recheckHandle);
        yield* deps.publishStatus({
          automation,
          manual: manualArmed,
          armed: false,
          blockers: [],
        });
        return;
      }

      if (!occluded) {
        yield* FiberHandle.clear(recheckHandle);
        yield* deps.publishStatus({
          automation,
          manual: manualArmed,
          armed: true,
          blockers: ["window_visible"],
        });
        return;
      }

      const [activeTunnelCount, hasLocalBackend, unprobedBackendCount] = yield* Effect.all(
        [
          deps.getActiveTunnelCount,
          deps.hasLocalBackend,
          deps.getUnprobedBackendCount ?? Effect.succeed(0),
        ],
        { concurrency: "unbounded" },
      );
      // An unprobed backend defers the install anyway, so skip the probe and its restart lease.
      const probed = hasLocalBackend && unprobedBackendCount === 0;

      const seq = yield* Ref.updateAndGet(probeCounter, (n) => n + 1);
      const requestId = `quiet-relaunch-${seq}`;
      yield* Effect.gen(function* () {
        const serverDecision = probed
          ? yield* deps.probeServer(requestId)
          : Option.none<DesktopTelemetryQuietRestartProbeResult>();

        // Re-verify the request, occlusion and tunnels right before executing in case the user
        // cancelled, or a window or tunnel appeared, while the probe was awaiting the server.
        const [currentAutomation, stillManualArmed] = yield* Effect.all([
          deps.getAutomationMode,
          deps.isManualArmed,
        ]);
        if (currentAutomation !== "install-when-idle" && !stillManualArmed) {
          yield* FiberHandle.clear(recheckHandle);
          yield* deps.publishStatus({
            automation: currentAutomation,
            armed: false,
            manual: false,
            blockers: [],
          });
          return false;
        }
        const stillOccluded = yield* deps.isOccluded;
        const currentTunnelCount = yield* deps.getActiveTunnelCount;
        // A backend (WSL) can start while the probe waits, and the install would stop it unchecked.
        const currentUnprobedBackendCount = yield* (
          deps.getUnprobedBackendCount ?? Effect.succeed(0)
        );
        const plan = resolveDesktopQuietRelaunchPlan({
          occluded: stillOccluded,
          activeTunnelCount: Math.max(activeTunnelCount, currentTunnelCount),
          serverDecision,
          hasLocalBackend,
          unprobedBackendCount: Math.max(unprobedBackendCount, currentUnprobedBackendCount),
        });

        if (plan.kind === "defer") {
          // A server that never answered (one that restarted mid-probe) will not send its idle
          // message, so it is retried as fast as a tunnel. Other work gets the slow fallback.
          if (plan.blockers.includes("window_visible")) {
            yield* FiberHandle.clear(recheckHandle);
          } else if (
            plan.blockers.includes("ssh_tunnel") ||
            (probed && Option.isNone(serverDecision))
          ) {
            yield* scheduleRecheck(SSH_TUNNEL_RECHECK_INTERVAL);
          } else {
            yield* scheduleRecheck(WORK_RECHECK_INTERVAL);
          }
          yield* deps.publishStatus({
            automation,
            manual: manualArmed,
            armed: true,
            blockers: plan.blockers,
          });
          return false;
        }

        yield* FiberHandle.clear(recheckHandle);
        yield* deps.publishStatus({
          automation,
          manual: manualArmed,
          armed: true,
          blockers: [],
        });

        // A started install runs to completion: a visibility or idle event can interrupt this
        // settle fiber, and an interrupt after the markers are written would leave them behind
        // without quitAndInstall. The backend stop must also finish before the fence is released.
        const started = yield* Effect.uninterruptible(deps.executeQuietInstall(downloadedVersion));
        // A refused install (fence, marker, cancel) publishes nothing the observer reacts to, so
        // retry through the recheck; it stops once the request is gone or a window shows.
        if (!started) yield* scheduleRecheck(SSH_TUNNEL_RECHECK_INTERVAL);
        return started;
      }).pipe(
        Effect.onExit((exit) =>
          probed && (!Exit.isSuccess(exit) || !exit.value)
            ? deps.releaseServerLease(requestId)
            : Effect.void,
        ),
      );
    });

    const scheduleCheckImpl = Effect.fn("desktop.quietRelaunch.scheduleCheck")(function* (
      clearRecheck: boolean,
    ) {
      const [automation, downloadedVersion, manualArmed, occluded, screenLocked] =
        yield* Effect.all(
          [
            deps.getAutomationMode,
            deps.getDownloadedVersion,
            deps.isManualArmed,
            deps.isOccluded,
            deps.isScreenLocked,
          ],
          { concurrency: "unbounded" },
        );

      const armed =
        downloadedVersion !== null && (automation === "install-when-idle" || manualArmed);

      if (!armed) {
        yield* FiberHandle.clear(settleHandle);
        if (clearRecheck) {
          yield* FiberHandle.clear(recheckHandle);
        }
        yield* deps.publishStatus({
          automation,
          manual: manualArmed,
          armed: false,
          blockers: [],
        });
        return;
      }

      if (!occluded) {
        // Any window becoming visible cancels an in-flight settle countdown immediately.
        yield* FiberHandle.clear(settleHandle);
        if (clearRecheck) {
          yield* FiberHandle.clear(recheckHandle);
        }
        yield* deps.publishStatus({
          automation,
          manual: manualArmed,
          armed: true,
          blockers: ["window_visible"],
        });
        return;
      }

      const delay = settleDelay(screenLocked);
      yield* FiberHandle.run(settleHandle, Effect.sleep(delay).pipe(Effect.andThen(evaluate)));
    });

    const scheduleCheck = scheduleCheckImpl(true);

    // Re-schedules a check after `interval`. SSH tunnels have no change stream, so it first polls
    // the count until it clears. One recheck is pending at a time; a new one replaces it.
    const scheduleRecheck = (interval: Duration.Duration) =>
      FiberHandle.run(
        recheckHandle,
        Effect.gen(function* () {
          yield* Effect.sleep(interval);
          yield* deps.getActiveTunnelCount.pipe(
            Effect.repeat({
              while: (activeTunnelCount) => activeTunnelCount > 0,
              schedule: Schedule.spaced(SSH_TUNNEL_RECHECK_INTERVAL),
            }),
          );
          yield* scheduleCheckImpl(false);
        }),
      );

    return {
      evaluate,
      scheduleCheck,
      handleVisibilityChanged: scheduleCheck,
      // Through the settle countdown, so a window that was just hidden or locked still waits it out.
      handleServerIdle: scheduleCheck,
    };
  },
);

/** Re-checks the quiet relaunch when a download, the automation mode or the manual request changes. */
export const scheduleChecksOnUpdateChanges = (
  updates: DesktopUpdates.DesktopUpdates["Service"],
  scheduleCheck: Effect.Effect<void>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { latest, changes } = yield* updates.subscribe;
      // The controller's own status publish also changes the state; re-checking on it would
      // restart the settle countdown and interrupt the check about to install.
      yield* Stream.concat(Stream.succeed(latest), changes).pipe(
        Stream.changesWith(
          (previous, next) =>
            previous.status === next.status &&
            previous.downloadedVersion === next.downloadedVersion &&
            previous.quietRelaunch?.automation === next.quietRelaunch?.automation &&
            previous.quietRelaunch?.manual === next.quietRelaunch?.manual,
        ),
        Stream.drop(1),
        Stream.runForEach(() => scheduleCheck),
      );
    }),
  );

export const listen: Effect.Effect<
  void,
  never,
  | DesktopAppSettings.DesktopAppSettings
  | DesktopBackendPool.DesktopBackendPool
  | DesktopSshEnvironment.DesktopSshEnvironment
  | DesktopTelemetryPublisher.DesktopTelemetryPublisher
  | DesktopUpdates.DesktopUpdates
  | ElectronApp.ElectronApp
  | ElectronPowerMonitor.ElectronPowerMonitor
  | ElectronWindow.ElectronWindow
  | Scope.Scope
> = Effect.gen(function* () {
  const desktopSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const pool = yield* DesktopBackendPool.DesktopBackendPool;
  const sshEnvironment = yield* DesktopSshEnvironment.DesktopSshEnvironment;
  const telemetry = yield* DesktopTelemetryPublisher.DesktopTelemetryPublisher;
  const updates = yield* DesktopUpdates.DesktopUpdates;
  const electronApp = yield* ElectronApp.ElectronApp;
  const powerMonitor = yield* ElectronPowerMonitor.ElectronPowerMonitor;
  const electronWindow = yield* ElectronWindow.ElectronWindow;

  let screenLocked = false;
  const visibilityEvents = yield* Queue.sliding<void>(1);
  const notifyVisibility = () => {
    Queue.offerUnsafe(visibilityEvents, undefined);
  };

  yield* Effect.all(
    [
      powerMonitor.onSimpleEvent("lock-screen", () => {
        screenLocked = true;
        notifyVisibility();
      }),
      powerMonitor.onSimpleEvent("unlock-screen", () => {
        screenLocked = false;
        notifyVisibility();
      }),
      powerMonitor.onSimpleEvent("suspend", () => {
        screenLocked = true;
        notifyVisibility();
      }),
      powerMonitor.onSimpleEvent("resume", () => {
        screenLocked = false;
        notifyVisibility();
      }),
    ],
    { concurrency: "unbounded" },
  );

  const isOccluded = Effect.gen(function* () {
    if (screenLocked) return true;
    const windows = yield* electronWindow.list;
    return windows.every((win) => win.isDestroyed() || !win.isVisible() || win.isMinimized());
  });

  const probeServer: QuietRelaunchControllerDeps["probeServer"] = (requestId) =>
    Effect.scoped(
      Effect.gen(function* () {
        const resultFiber = yield* telemetry.quietRestartProbeResults.pipe(
          Stream.filter((result) => result.requestId === requestId),
          Stream.runHead,
          Effect.timeoutOption(PROBE_RESPONSE_TIMEOUT),
          Effect.map(Option.flatten),
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* telemetry.publishQuietRestartProbe({
          version: 1,
          type: "quietRestartProbe",
          requestId,
        });
        return yield* Fiber.join(resultFiber);
      }),
    ).pipe(Effect.orElseSucceed(() => Option.none<DesktopTelemetryQuietRestartProbeResult>()));

  const controller = yield* makeQuietRelaunchController({
    isOccluded,
    isScreenLocked: Effect.sync(() => screenLocked),
    getActiveTunnelCount: sshEnvironment.activeTunnelCount,
    hasLocalBackend: desktopSettings.get.pipe(
      Effect.map((settings) => settings.localEnvironmentEnabled),
    ),
    // Only the primary answers the quiet-restart probe; any other running pooled backend (WSL)
    // would be stopped by a full install without an idle check.
    getUnprobedBackendCount: pool.list.pipe(
      Effect.flatMap((instances) =>
        Effect.filter(instances, (instance) =>
          instance.id === DesktopBackendPool.PRIMARY_INSTANCE_ID
            ? Effect.succeed(false)
            : instance.snapshot.pipe(Effect.map((snapshot) => snapshot.desiredRunning)),
        ),
      ),
      Effect.map((instances) => instances.length),
    ),
    getAutomationMode: updates.getAutomationMode,
    getDownloadedVersion: updates.getState.pipe(
      Effect.map((state) => (state.status === "downloaded" ? state.downloadedVersion : null)),
    ),
    isManualArmed: updates.isQuietRelaunchArmed,
    probeServer,
    releaseServerLease: (requestId) =>
      telemetry.publishQuietRestartRelease({
        version: 1,
        type: "quietRestartRelease",
        requestId,
      }),
    executeQuietInstall: Effect.fn("desktop.quietRelaunch.executeQuietInstall")(
      function* (expectedVersion) {
        yield* logInfo("starting quiet relaunch", { expectedVersion });
        const result = yield* updates.installQuiet({
          expectedVersion,
          isStillOccluded: isOccluded,
        });
        return result.accepted && !result.failed;
      },
    ),
    publishStatus: updates.setQuietRelaunchStatus,
  });

  // Attach visibility listeners to existing and future Electron BrowserWindows.
  const attachWindowListeners = (win: Electron.BrowserWindow) => {
    if (win.isDestroyed()) return;
    win.on("show", notifyVisibility);
    win.on("hide", notifyVisibility);
    win.on("minimize", notifyVisibility);
    win.on("restore", notifyVisibility);
    win.on("closed", notifyVisibility);
  };
  const initialWindows = yield* electronWindow.list;
  for (const win of initialWindows) {
    attachWindowListeners(win);
  }
  yield* electronApp.onBrowserWindowCreated((win) => {
    attachWindowListeners(win);
    notifyVisibility();
  });

  yield* Queue.take(visibilityEvents).pipe(
    Effect.andThen(controller.handleVisibilityChanged),
    Effect.forever,
    Effect.forkScoped,
  );

  yield* scheduleChecksOnUpdateChanges(updates, controller.scheduleCheck).pipe(Effect.forkScoped);

  yield* telemetry.quietRestartIdleTransitions.pipe(
    Stream.runForEach(() => controller.handleServerIdle),
    Effect.forkScoped,
  );

  yield* controller.scheduleCheck;
});
