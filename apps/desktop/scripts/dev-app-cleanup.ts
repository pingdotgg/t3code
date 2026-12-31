import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const termWait = Duration.millis(1_500);
const killWait = Duration.seconds(1);
const pollInterval = Duration.millis(100);

export const devAppPattern = (desktopDir: string) =>
  `(^| )--t3code-dev-root=${desktopDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}( |$)`;

// Every Electron main process for this checkout, including copies no child handle points at,
// such as one left running by an earlier supervisor.
export const findDevApps = Effect.fn("DevAppCleanup.findDevApps")(function* (desktopDir: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const lines = yield* spawner
    .lines(ChildProcess.make("pgrep", ["-f", "--", devAppPattern(desktopDir)]))
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  return lines
    .map((line) => Number(line.trim()))
    .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid);
});

const signalDevApps = Effect.fn("DevAppCleanup.signalDevApps")(function* (
  desktopDir: string,
  signal: "TERM" | "KILL",
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  yield* spawner
    .exitCode(ChildProcess.make("pkill", [`-${signal}`, "-f", "--", devAppPattern(desktopDir)]))
    .pipe(Effect.ignore);
});

const waitForDevAppsGone = (desktopDir: string, timeout: Duration.Duration) =>
  findDevApps(desktopDir).pipe(
    Effect.repeat({ until: (pids) => pids.length === 0, schedule: Schedule.spaced(pollInterval) }),
    Effect.timeoutOrElse({ duration: timeout, orElse: () => findDevApps(desktopDir) }),
  );

// Stop every running copy of this checkout's app: TERM, then KILL whatever is still there.
export const terminateDevApps = Effect.fn("DevAppCleanup.terminateDevApps")(function* (
  desktopDir: string,
) {
  if ((yield* findDevApps(desktopDir)).length === 0) return;

  yield* signalDevApps(desktopDir, "TERM");
  if ((yield* waitForDevAppsGone(desktopDir, termWait)).length === 0) return;

  yield* signalDevApps(desktopDir, "KILL");
  const survivors = yield* waitForDevAppsGone(desktopDir, killWait);
  if (survivors.length > 0) {
    yield* Console.error(
      `[dev-electron] could not stop base-layer (Dev) pid ${survivors.join(", ")}; the next launch may lose the single-instance lock`,
    );
  }
});

// dev-electron.mjs is an imperative supervisor; this is its one way into these effects.
export const runDevAppCleanup = <A>(
  effect: Effect.Effect<A, never, ChildProcessSpawner.ChildProcessSpawner>,
) => Effect.runPromise(effect.pipe(Effect.provide(NodeServices.layer)));
