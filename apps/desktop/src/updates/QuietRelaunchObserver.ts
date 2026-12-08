import {
  ORCHESTRATION_PROTOCOL_VERSION,
  type DesktopQuietRelaunchStatus,
  type DesktopQuietRestartBlocker,
  type DesktopQuietRestartMode,
  type DesktopTelemetryQuietRestartProbeResult,
  type DesktopUpdateAutomationMode,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberHandle from "effect/FiberHandle";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopHomeOwner from "../backend/DesktopHomeOwner.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopSshEnvironment from "../ssh/DesktopSshEnvironment.ts";
import * as DesktopTelemetryPublisher from "../telemetry/DesktopTelemetryPublisher.ts";
import * as DesktopUpdates from "./DesktopUpdates.ts";
import {
  readBackendIdleMarker,
  removeBackendIdleMarker,
  type DetachedBackendHandoff,
} from "./quietRelaunchMarker.ts";

const { logInfo, logWarning } = DesktopObservability.makeComponentLogger("quiet-relaunch");

const OCCLUDED_SETTLE_DELAY = Duration.seconds(60);
const LOCKED_SETTLE_DELAY = Duration.seconds(10);
const PROBE_RESPONSE_TIMEOUT = Duration.seconds(5);
const SSH_TUNNEL_RECHECK_INTERVAL = Duration.seconds(5);

export interface QuietRelaunchPlanInput {
  readonly occluded: boolean;
  readonly activeTunnelCount: number;
  readonly serverDecision: Option.Option<DesktopTelemetryQuietRestartProbeResult>;
  readonly hasLocalBackend: boolean;
  readonly allowUiOnlyDetach: boolean;
  readonly targetProtocolVersion: number | null;
  /**
   * Running pooled backends other than the probed primary (such as a WSL instance). They have no
   * quiet-restart probe channel, so their idleness cannot be confirmed.
   */
  readonly unprobedBackendCount?: number;
}

export type QuietRelaunchPlan =
  | {
      readonly kind: "install";
      readonly mode: DesktopQuietRestartMode;
      readonly blockers: ReadonlyArray<DesktopQuietRestartBlocker>;
    }
  | {
      readonly kind: "defer";
      readonly blockers: ReadonlyArray<DesktopQuietRestartBlocker>;
    };

function settleDelayForState(screenLocked: boolean): Duration.Duration {
  return screenLocked ? LOCKED_SETTLE_DELAY : OCCLUDED_SETTLE_DELAY;
}

/**
 * Combines local window occlusion, local SSH tunnel activity, and the server's atomic
 * QuietRestartGate verdict into a Phase 1 (full) or Phase 2 (ui-only) relaunch decision.
 */
export function resolveDesktopQuietRelaunchPlan(input: QuietRelaunchPlanInput): QuietRelaunchPlan {
  if (!input.occluded) {
    return { kind: "defer", blockers: ["window_visible"] };
  }

  const tunnelBlockers: DesktopQuietRestartBlocker[] =
    input.activeTunnelCount > 0 ? ["ssh_tunnel"] : [];

  // Either install mode ends this shell, and a full install stops every pooled backend. A running
  // backend the probe cannot reach may be busy, so defer rather than assume it is idle.
  if ((input.unprobedBackendCount ?? 0) > 0) {
    return { kind: "defer", blockers: [...tunnelBlockers, "active_run"] };
  }

  if (!input.hasLocalBackend) {
    if (tunnelBlockers.length === 0) {
      return { kind: "install", mode: "full", blockers: [] };
    }
    return { kind: "defer", blockers: tunnelBlockers };
  }

  if (Option.isNone(input.serverDecision)) {
    return {
      kind: "defer",
      blockers: tunnelBlockers.length > 0 ? tunnelBlockers : ["active_run"],
    };
  }

  const server = input.serverDecision.value;
  const combinedBlockers: DesktopQuietRestartBlocker[] = [
    ...server.blockers,
    ...tunnelBlockers.filter((b) => !server.blockers.includes(b)),
  ];

  // Phase 1: full restart only when both server and local tunnels are completely idle.
  if (server.admitted && server.mode === "full" && tunnelBlockers.length === 0) {
    return { kind: "install", mode: "full", blockers: [] };
  }

  // Phase 2: a protocol-compatible UI-only shell swap keeps the running backend and its remote
  // clients alive. A local SSH tunnel's ssh process belongs to the outgoing shell and dies with
  // it, so an open tunnel defers the relaunch instead of silently losing the tunnel.
  if (
    tunnelBlockers.length === 0 &&
    input.allowUiOnlyDetach &&
    input.targetProtocolVersion !== null &&
    server.serverProtocolVersion === input.targetProtocolVersion &&
    server.admitted &&
    server.mode === "ui-only"
  ) {
    return {
      kind: "install",
      mode: "ui-only",
      blockers: combinedBlockers,
    };
  }

  return {
    kind: "defer",
    blockers: combinedBlockers,
  };
}

/** Whether this install can keep the local backend running across a UI-only shell swap. */
export function allowsUiOnlyDetach(
  environment: Pick<DesktopEnvironment.DesktopEnvironment["Service"], "platform" | "appImagePath">,
): boolean {
  // An AppImage unmounts when main exits, and a backend kept running from it dies with SIGBUS.
  return environment.platform !== "win32" && Option.isNone(environment.appImagePath);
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
  readonly getDownloadedProtocolVersion: Effect.Effect<number | null>;
  readonly isManualArmed: Effect.Effect<boolean>;
  readonly probeServer: (input: {
    readonly requestId: string;
    readonly targetVersion: string;
    readonly targetProtocolVersion: number;
    readonly allowUiOnlyDetach: boolean;
  }) => Effect.Effect<Option.Option<DesktopTelemetryQuietRestartProbeResult>>;
  readonly releaseServerLease: (requestId: string) => Effect.Effect<void>;
  readonly executeQuietInstall: (
    mode: DesktopQuietRestartMode,
    expectedVersion: string,
    serverDecision: Option.Option<DesktopTelemetryQuietRestartProbeResult>,
  ) => Effect.Effect<boolean>;
  readonly publishStatus: (status: DesktopQuietRelaunchStatus) => Effect.Effect<void>;
  readonly getDetachedBackendVersion: Effect.Effect<string | null>;
  readonly rolloverDetachedBackend: Effect.Effect<boolean>;
  readonly allowUiOnlyDetach?: boolean;
}

export interface QuietRelaunchController {
  readonly evaluate: Effect.Effect<void>;
  readonly scheduleCheck: Effect.Effect<void>;
  readonly handleVisibilityChanged: Effect.Effect<void>;
  readonly handleServerIdleChanged: (idle: boolean) => Effect.Effect<void>;
}

/**
 * Pure Effect controller for Phase 1 + Phase 2 quiet relaunch scheduling and detached backend rollover.
 * Separated from Electron window wiring so every timing and multi-machine edge case is unit-tested with TestClock.
 */
export const makeQuietRelaunchController = Effect.fn("desktop.quietRelaunch.makeController")(
  function* (
    deps: QuietRelaunchControllerDeps,
  ): Effect.fn.Return<QuietRelaunchController, never, Scope.Scope> {
    const settleHandle = yield* FiberHandle.make<void>();
    const tunnelRecheckHandle = yield* FiberHandle.make<void>();
    const settleDelay = deps.settleDelay ?? settleDelayForState;
    const allowUiOnlyDetach = deps.allowUiOnlyDetach ?? true;
    const probeCounter = yield* Ref.make(0);

    const publishState = (input: {
      readonly automation: DesktopUpdateAutomationMode;
      readonly armed: boolean;
      readonly manual: boolean;
      readonly mode: DesktopQuietRestartMode | null;
      readonly blockers: ReadonlyArray<DesktopQuietRestartBlocker>;
      readonly detachedBackendVersion: string | null;
    }) =>
      deps.publishStatus({
        automation: input.automation,
        armed: input.armed,
        manual: input.manual,
        mode: input.mode,
        blockers: input.blockers,
        detachedBackendVersion: input.detachedBackendVersion,
        pendingBackendRollover: input.detachedBackendVersion !== null,
      });

    const evaluate: Effect.Effect<void> = Effect.gen(function* () {
      const [
        automation,
        downloadedVersion,
        downloadedProtocolVersion,
        manualArmed,
        occluded,
        detachedBackendVersion,
      ] = yield* Effect.all(
        [
          deps.getAutomationMode,
          deps.getDownloadedVersion,
          deps.getDownloadedProtocolVersion,
          deps.isManualArmed,
          deps.isOccluded,
          deps.getDetachedBackendVersion,
        ],
        { concurrency: "unbounded" },
      );

      const armed =
        downloadedVersion !== null && (automation === "install-when-idle" || manualArmed);

      if (!armed || downloadedVersion === null) {
        yield* FiberHandle.clear(tunnelRecheckHandle);
        yield* publishState({
          automation,
          manual: manualArmed,
          armed: false,
          mode: null,
          blockers: [],
          detachedBackendVersion,
        });
        return;
      }

      if (!occluded) {
        yield* FiberHandle.clear(tunnelRecheckHandle);
        yield* publishState({
          automation,
          manual: manualArmed,
          armed: true,
          mode: null,
          blockers: ["window_visible"],
          detachedBackendVersion,
        });
        return;
      }

      const getUnprobedBackendCount = deps.getUnprobedBackendCount ?? Effect.succeed(0);
      const [activeTunnelCount, hasLocalBackend] = yield* Effect.all(
        [deps.getActiveTunnelCount, deps.hasLocalBackend],
        { concurrency: "unbounded" },
      );

      const seq = yield* Ref.updateAndGet(probeCounter, (n) => n + 1);
      const requestId = `quiet-relaunch-${seq}`;
      const probeAllowUiOnlyDetach = allowUiOnlyDetach && downloadedProtocolVersion !== null;
      yield* Effect.gen(function* () {
        const serverDecision = hasLocalBackend
          ? yield* deps.probeServer({
              requestId,
              targetVersion: downloadedVersion,
              targetProtocolVersion: downloadedProtocolVersion ?? ORCHESTRATION_PROTOCOL_VERSION,
              allowUiOnlyDetach: probeAllowUiOnlyDetach,
            })
          : Option.none<DesktopTelemetryQuietRestartProbeResult>();

        // Re-verify the request, occlusion and tunnels right before executing in case the user
        // cancelled, or a window or tunnel appeared, while the probe was awaiting the server.
        const [currentAutomation, stillManualArmed] = yield* Effect.all([
          deps.getAutomationMode,
          deps.isManualArmed,
        ]);
        if (currentAutomation !== "install-when-idle" && !stillManualArmed) {
          yield* FiberHandle.clear(tunnelRecheckHandle);
          yield* publishState({
            automation: currentAutomation,
            armed: false,
            manual: false,
            mode: null,
            blockers: [],
            detachedBackendVersion,
          });
          return false;
        }
        const stillOccluded = yield* deps.isOccluded;
        const currentTunnelCount = yield* deps.getActiveTunnelCount;
        const unprobedBackendCount = yield* getUnprobedBackendCount;
        const plan = resolveDesktopQuietRelaunchPlan({
          occluded: stillOccluded,
          activeTunnelCount: Math.max(activeTunnelCount, currentTunnelCount),
          serverDecision,
          hasLocalBackend,
          unprobedBackendCount,
          allowUiOnlyDetach,
          targetProtocolVersion: downloadedProtocolVersion,
        });

        if (plan.kind === "defer") {
          if (plan.blockers.includes("ssh_tunnel")) {
            yield* scheduleTunnelRecheck;
          } else {
            yield* FiberHandle.clear(tunnelRecheckHandle);
          }
          yield* publishState({
            automation,
            manual: manualArmed,
            armed: true,
            mode: null,
            blockers: plan.blockers,
            detachedBackendVersion,
          });
          return false;
        }

        yield* FiberHandle.clear(tunnelRecheckHandle);
        yield* publishState({
          automation,
          manual: manualArmed,
          armed: true,
          mode: plan.mode,
          blockers: plan.blockers,
          detachedBackendVersion,
        });

        if (
          plan.mode === "ui-only" &&
          Option.isSome(serverDecision) &&
          serverDecision.value.mode === "full"
        ) {
          yield* deps.releaseServerLease(requestId);
        }
        // A started install runs to completion in every mode: a visibility or idle event can
        // interrupt this settle fiber, and an interrupt after the markers are written would leave
        // them behind without quitAndInstall. A full install must also finish its backend stop
        // before the fence is released.
        const started = yield* Effect.uninterruptible(
          deps.executeQuietInstall(plan.mode, downloadedVersion, serverDecision),
        );
        // A refused install (fence, detach, owner) publishes nothing the observer reacts to, so
        // retry through the tunnel recheck; it stops once the request is gone or a window shows.
        if (!started) yield* scheduleTunnelRecheck;
        return started && plan.mode === "full";
      }).pipe(
        Effect.onExit((exit) =>
          hasLocalBackend && (!Exit.isSuccess(exit) || !exit.value)
            ? deps.releaseServerLease(requestId)
            : Effect.void,
        ),
      );
    });

    const scheduleCheckImpl = Effect.fn("desktop.quietRelaunch.scheduleCheck")(function* (
      clearTunnelRecheck: boolean,
    ) {
      const [automation, downloadedVersion, manualArmed, occluded, screenLocked, detachedVersion] =
        yield* Effect.all(
          [
            deps.getAutomationMode,
            deps.getDownloadedVersion,
            deps.isManualArmed,
            deps.isOccluded,
            deps.isScreenLocked,
            deps.getDetachedBackendVersion,
          ],
          { concurrency: "unbounded" },
        );

      const armed =
        downloadedVersion !== null && (automation === "install-when-idle" || manualArmed);

      if (!armed) {
        yield* FiberHandle.clear(settleHandle);
        if (clearTunnelRecheck) {
          yield* FiberHandle.clear(tunnelRecheckHandle);
        }
        yield* publishState({
          automation,
          manual: manualArmed,
          armed: false,
          mode: null,
          blockers: [],
          detachedBackendVersion: detachedVersion,
        });
        return;
      }

      if (!occluded) {
        // Any window becoming visible cancels an in-flight settle countdown immediately.
        yield* FiberHandle.clear(settleHandle);
        if (clearTunnelRecheck) {
          yield* FiberHandle.clear(tunnelRecheckHandle);
        }
        yield* publishState({
          automation,
          manual: manualArmed,
          armed: true,
          mode: null,
          blockers: ["window_visible"],
          detachedBackendVersion: detachedVersion,
        });
        return;
      }

      const delay = settleDelay(screenLocked);
      yield* FiberHandle.run(settleHandle, Effect.sleep(delay).pipe(Effect.andThen(evaluate)));
    });

    const scheduleCheck = scheduleCheckImpl(true);

    // SSH tunnels have no change stream, so poll the count until it clears and re-schedule a check.
    const scheduleTunnelRecheck = FiberHandle.run(
      tunnelRecheckHandle,
      Effect.gen(function* () {
        yield* Effect.sleep(SSH_TUNNEL_RECHECK_INTERVAL);
        yield* deps.getActiveTunnelCount.pipe(
          Effect.repeat({
            while: (activeTunnelCount) => activeTunnelCount > 0,
            schedule: Schedule.spaced(SSH_TUNNEL_RECHECK_INTERVAL),
          }),
        );
        yield* scheduleCheckImpl(false);
      }),
    );

    const handleServerIdleChanged = Effect.fn("desktop.quietRelaunch.handleServerIdleChanged")(
      function* (idle: boolean) {
        if (!idle) return;
        // Phase 2: roll over a detached older backend the moment it becomes idle with no tunnels.
        const detachedVersion = yield* deps.getDetachedBackendVersion;
        if (detachedVersion !== null) {
          const activeTunnels = yield* deps.getActiveTunnelCount;
          if (activeTunnels === 0) {
            const rolledOver = yield* deps.rolloverDetachedBackend;
            if (rolledOver) {
              const [automation, downloadedVersion, manualArmed] = yield* Effect.all(
                [deps.getAutomationMode, deps.getDownloadedVersion, deps.isManualArmed],
                { concurrency: "unbounded" },
              );
              yield* publishState({
                automation,
                manual: manualArmed,
                armed:
                  downloadedVersion !== null && (automation === "install-when-idle" || manualArmed),
                mode: null,
                blockers: [],
                detachedBackendVersion: null,
              });
            }
          }
        }

        // Also re-check any pending Phase 1 quiet relaunch waiting on server idle, through the
        // settle countdown so a window that was just hidden or locked still waits it out.
        yield* scheduleCheck;
      },
    );

    return {
      evaluate,
      scheduleCheck,
      handleVisibilityChanged: scheduleCheck,
      handleServerIdleChanged,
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

export interface DetachedBackendRolloverDeps<E = never> {
  readonly handoffRef: Ref.Ref<Option.Option<DetachedBackendHandoff>>;
  readonly appVersion: string;
  readonly isProcessAlive: (pid: number) => boolean;
  readonly terminate: (pid: number) => Effect.Effect<void, E>;
  readonly awaitHomeOwnershipRelease: Effect.Effect<boolean, E>;
  readonly removeIdleMarker: Effect.Effect<void, E>;
  readonly stopPrimary: Effect.Effect<void, E>;
  readonly startPrimary: Effect.Effect<void, E>;
  readonly logInfo?: (
    message: string,
    annotations?: Record<string, unknown>,
  ) => Effect.Effect<void>;
  readonly logWarning?: (
    message: string,
    annotations?: Record<string, unknown>,
  ) => Effect.Effect<void>;
}

export const makeDetachedBackendRollover = Effect.fn(
  "desktop.quietRelaunch.makeDetachedBackendRollover",
)(function* <E = never>(
  deps: DetachedBackendRolloverDeps<E>,
): Effect.fn.Return<Effect.Effect<boolean>> {
  const inProgress = yield* Ref.make(false);
  const info = deps.logInfo ?? (() => Effect.void);
  const warn = deps.logWarning ?? (() => Effect.void);

  const runRollover = Effect.gen(function* () {
    const handoff = yield* Ref.get(deps.handoffRef);
    if (Option.isNone(handoff)) return false;

    yield* info("rolling over detached local backend onto updated build", {
      fromServerVersion: handoff.value.serverVersion,
      toAppVersion: deps.appVersion,
      pid: handoff.value.pid,
    });

    if (deps.isProcessAlive(handoff.value.pid)) {
      yield* deps.terminate(handoff.value.pid);
      const released = yield* deps.awaitHomeOwnershipRelease;
      if (!released) {
        // The old backend still owns the home, so a replacement would exit with code 78. Keep the
        // rollover pending and retry on the next idle instead.
        yield* warn("detached backend still owns the home; will retry rollover on next idle", {
          pid: handoff.value.pid,
        });
        return false;
      }
    }

    yield* deps.removeIdleMarker;
    yield* deps.stopPrimary;
    yield* deps.startPrimary;
    yield* Ref.set(deps.handoffRef, Option.none());
    return true;
  }).pipe(
    Effect.catchCause((cause) =>
      warn("detached backend rollover failed; will retry on next idle", {
        cause: String(cause),
      }).pipe(Effect.as(false)),
    ),
  );

  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const acquired = yield* Ref.modify(inProgress, (running) =>
        running ? ([false, true] as const) : ([true, true] as const),
      );
      if (!acquired) return false;
      return yield* restore(runRollover).pipe(Effect.ensuring(Ref.set(inProgress, false)));
    }),
  );
});

export const listen: Effect.Effect<
  void,
  never,
  | DesktopEnvironment.DesktopEnvironment
  | DesktopState.DesktopState
  | DesktopAppSettings.DesktopAppSettings
  | DesktopBackendPool.DesktopBackendPool
  | DesktopSshEnvironment.DesktopSshEnvironment
  | DesktopTelemetryPublisher.DesktopTelemetryPublisher
  | DesktopUpdates.DesktopUpdates
  | ElectronApp.ElectronApp
  | ElectronPowerMonitor.ElectronPowerMonitor
  | ElectronWindow.ElectronWindow
  | FileSystem.FileSystem
  | Path.Path
  | Scope.Scope
> = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const desktopState = yield* DesktopState.DesktopState;
  const desktopSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const pool = yield* DesktopBackendPool.DesktopBackendPool;
  const sshEnvironment = yield* DesktopSshEnvironment.DesktopSshEnvironment;
  const telemetry = yield* DesktopTelemetryPublisher.DesktopTelemetryPublisher;
  const updates = yield* DesktopUpdates.DesktopUpdates;
  const electronApp = yield* ElectronApp.ElectronApp;
  const powerMonitor = yield* ElectronPowerMonitor.ElectronPowerMonitor;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const rolloverContext = yield* Effect.context<
    DesktopEnvironment.DesktopEnvironment | FileSystem.FileSystem | Path.Path
  >();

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

  const probeServer: QuietRelaunchControllerDeps["probeServer"] = (input) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { requestId } = input;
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
          targetVersion: input.targetVersion,
          targetProtocolVersion: input.targetProtocolVersion,
          allowUiOnlyDetach: input.allowUiOnlyDetach,
        });
        return yield* Fiber.join(resultFiber);
      }),
    ).pipe(Effect.orElseSucceed(() => Option.none<DesktopTelemetryQuietRestartProbeResult>()));

  const rolloverDetachedBackend = yield* makeDetachedBackendRollover({
    handoffRef: desktopState.detachedBackendHandoff,
    appVersion: environment.appVersion,
    isProcessAlive: DesktopHomeOwner.isProcessAlive,
    terminate: (pid) =>
      Effect.sync(() => {
        try {
          process.kill(pid, "SIGTERM");
        } catch {}
      }),
    awaitHomeOwnershipRelease: DesktopHomeOwner.awaitHomeOwnershipRelease().pipe(
      Effect.provideContext(rolloverContext),
    ),
    removeIdleMarker: removeBackendIdleMarker(environment.baseDir).pipe(
      Effect.provideContext(rolloverContext),
    ),
    stopPrimary: pool.primary.pipe(Effect.flatMap((primary) => primary.stop())),
    startPrimary: pool.primary.pipe(Effect.flatMap((primary) => primary.start)),
    logInfo,
    logWarning,
  });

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
    getAutomationMode: desktopSettings.get.pipe(
      Effect.map((settings) => settings.updateAutomation),
    ),
    getDownloadedVersion: updates.getState.pipe(
      Effect.map((state) => (state.status === "downloaded" ? state.downloadedVersion : null)),
    ),
    getDownloadedProtocolVersion: updates.getDownloadedProtocolVersion,
    isManualArmed: updates.isQuietRelaunchArmed,
    probeServer,
    releaseServerLease: (requestId) =>
      telemetry.publishQuietRestartRelease({
        version: 1,
        type: "quietRestartRelease",
        requestId,
      }),
    executeQuietInstall: Effect.fn("desktop.quietRelaunch.executeQuietInstall")(
      function* (mode, expectedVersion, serverDecision) {
        yield* logInfo("starting quiet relaunch", { mode, expectedVersion });
        const result = yield* updates.installQuiet({
          mode,
          expectedVersion,
          isStillOccluded: isOccluded,
          ...(Option.isSome(serverDecision)
            ? {
                serverVersion: serverDecision.value.serverVersion,
                serverProtocolVersion: serverDecision.value.serverProtocolVersion,
              }
            : {}),
        });
        return result.accepted && !result.failed;
      },
    ),
    publishStatus: updates.setQuietRelaunchStatus,
    getDetachedBackendVersion: Ref.get(desktopState.detachedBackendHandoff).pipe(
      Effect.map(Option.map((handoff) => handoff.serverVersion)),
      Effect.map(Option.getOrNull),
    ),
    rolloverDetachedBackend,
    allowUiOnlyDetach: allowsUiOnlyDetach(environment),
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
    Stream.runForEach((transition) => controller.handleServerIdleChanged(transition.idle)),
    Effect.forkScoped,
  );

  // When running attached to a Phase 2 detached backend whose telemetry pipe belonged to the
  // prior Electron process, poll its runtime idle marker (and liveness) until rollover completes.
  yield* Effect.gen(function* () {
    const handoff = yield* Ref.get(desktopState.detachedBackendHandoff);
    if (Option.isNone(handoff)) return false;
    if (!DesktopHomeOwner.isProcessAlive(handoff.value.pid)) {
      yield* controller.handleServerIdleChanged(true);
      return Option.isSome(yield* Ref.get(desktopState.detachedBackendHandoff));
    }
    const marker = yield* readBackendIdleMarker(environment.baseDir);
    if (Option.isSome(marker) && marker.value.pid === handoff.value.pid && marker.value.idle) {
      yield* controller.handleServerIdleChanged(true);
      return Option.isSome(yield* Ref.get(desktopState.detachedBackendHandoff));
    }
    return true;
  }).pipe(
    Effect.repeat({
      while: (keepWatching) => keepWatching,
      schedule: Schedule.spaced(Duration.seconds(2)),
    }),
    Effect.asVoid,
    Effect.forkScoped,
  );

  yield* controller.scheduleCheck;
});
