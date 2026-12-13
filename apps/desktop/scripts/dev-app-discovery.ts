import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

export const devAppPattern = (desktopDir: string) =>
  `(^| )--t3code-dev-root=${desktopDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}( |$)`;

// Discovery helps explain who holds the single-instance lock. Only the supervisor
// that spawned an app can signal it.
export const findDevApps = Effect.fn("DevAppCleanup.findDevApps")(function* (desktopDir: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const lines = yield* spawner
    .lines(ChildProcess.make("pgrep", ["-f", "--", devAppPattern(desktopDir)]))
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  return lines
    .map((line) => Number(line.trim()))
    .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid);
});

// dev-electron.mjs is an imperative supervisor; this is its one way into these effects.
export const runDevAppDiscovery = <A>(
  effect: Effect.Effect<A, never, ChildProcessSpawner.ChildProcessSpawner>,
) => Effect.runPromise(effect.pipe(Effect.provide(NodeServices.layer)));
