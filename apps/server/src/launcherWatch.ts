import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as HostProcess from "@t3tools/shared/HostProcess";

// Desktop pipe EOF triggers an immediate recheck; keep a long fallback poll for non-pipe losses.
const DEFAULT_POLL_INTERVAL = Duration.seconds(30);
const PIPE_EOF_RECHECK_DELAY = Duration.millis(200);
// The desktop's SIGTERM grace before it escalates to SIGKILL; a lost launcher cannot escalate.
const DEFAULT_SHUTDOWN_GRACE = Duration.seconds(5);

// Capture before config and bootstrap reads to detect launcher loss during startup.
const startupParentPid = process.ppid;

const pipeStateListeners = new Set<() => void>();
let activeDesktopPipeCount = 0;

function notifyPipeStateListeners(): void {
  for (const listener of pipeStateListeners) {
    try {
      listener();
    } catch {}
  }
}

/** Tracks an open desktop telemetry pipe so launcher watches park at 0 wakeups/s until EOF. */
export function setDesktopLauncherPipeActive(active: boolean): void {
  const wasActive = activeDesktopPipeCount > 0;
  activeDesktopPipeCount = active
    ? activeDesktopPipeCount + 1
    : Math.max(0, activeDesktopPipeCount - 1);
  const isActive = activeDesktopPipeCount > 0;
  if (wasActive !== isActive) {
    notifyPipeStateListeners();
  }
}

/** Wakes active launcher watches immediately when the desktop telemetry pipe reaches EOF. */
export function notifyDesktopLauncherPipeClosed(): void {
  notifyPipeStateListeners();
}

interface LauncherWatchOptions {
  readonly launcherPid?: number;
  readonly getParentPid?: () => number;
  readonly interval?: Duration.Input;
}

/**
 * Any parent change signals launcher loss, including adoption by a Linux subreaper;
 * otherwise an orphan backend keeps its ownership lock and blocks replacement launches.
 * Skip init-launched backends and Windows, which retains the exited parent's id.
 */
const awaitLauncherLoss = Effect.fn("launcherWatch.awaitLauncherLoss")(function* (
  options?: LauncherWatchOptions,
): Effect.fn.Return<void> {
  const platform = yield* HostProcess.Platform;
  const launcherPid = options?.launcherPid ?? startupParentPid;
  const getParentPid = options?.getParentPid ?? (() => process.ppid);
  const explicitInterval = options?.interval !== undefined;
  const interval = options?.interval ?? DEFAULT_POLL_INTERVAL;
  if (platform === "win32" || launcherPid <= 1) return yield* Effect.never;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const pipeChanged = yield* Queue.sliding<void>(1);
      const onPipeChanged = () => {
        Queue.offerUnsafe(pipeChanged, undefined);
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          pipeStateListeners.add(onPipeChanged);
        }),
        () =>
          Effect.sync(() => {
            pipeStateListeners.delete(onPipeChanged);
          }),
      );
      while (true) {
        const parentPid = getParentPid();
        if (parentPid !== launcherPid) {
          return yield* Effect.logWarning("desktop launcher is gone; shutting down the backend", {
            launcherPid,
            parentPid,
          });
        }
        if (!explicitInterval && activeDesktopPipeCount > 0) {
          // OS closes the desktop telemetry pipe immediately on launcher exit/SIGKILL (0 wakeups/s while open).
          yield* Queue.take(pipeChanged);
          if (activeDesktopPipeCount === 0 && getParentPid() === launcherPid) {
            // Reparenting can trail pipe EOF briefly; recheck once before returning to the fallback interval.
            yield* Effect.sleep(PIPE_EOF_RECHECK_DELAY);
          }
          continue;
        }
        const wokeByPipe = Option.isSome(
          yield* Queue.take(pipeChanged).pipe(Effect.timeoutOption(interval)),
        );
        if (wokeByPipe && activeDesktopPipeCount === 0 && getParentPid() === launcherPid) {
          yield* Effect.sleep(PIPE_EOF_RECHECK_DELAY);
        }
      }
    }),
  );
});

/**
 * Interrupts `run` when the launcher is lost, and exits the process if shutdown outlasts the
 * grace period: a stuck cleanup step would otherwise keep holding the T3 home's ownership lock.
 */
export const stopOnLauncherLoss = <A, E, R>(
  run: Effect.Effect<A, E, R>,
  options?: LauncherWatchOptions & {
    readonly shutdownGrace?: Duration.Input;
    readonly exit?: () => void;
  },
) =>
  Effect.raceFirst(
    run,
    awaitLauncherLoss(options).pipe(
      Effect.andThen(
        Effect.forkDetach(
          Effect.sleep(options?.shutdownGrace ?? DEFAULT_SHUTDOWN_GRACE).pipe(
            Effect.andThen(Effect.logWarning("backend shutdown timed out after launcher loss")),
            Effect.andThen(Effect.sync(options?.exit ?? (() => process.exit(1)))),
          ),
        ),
      ),
      // End like SIGTERM does (interrupt-only exit, so the runtime forces process exit).
      Effect.andThen(Effect.interrupt),
    ),
  );
