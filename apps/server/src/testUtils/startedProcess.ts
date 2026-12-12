import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as WorkerProcessSpawner from "../process/WorkerProcessSpawner.ts";

/**
 * A spawner that hands out one process that already runs and exits 200 ms later, so a deadline
 * under test times no process start: the first one on a fresh Windows runner took 1.6 s.
 */
export const makeStartedProcessSpawner = Effect.fn("makeStartedProcessSpawner")(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(process.execPath, [
      "-e",
      "process.stderr.write('ready'); setTimeout(() => {}, 200);",
    ]),
  );
  yield* child.stderr.pipe(Stream.take(1), Stream.runDrain);
  const started = ChildProcessSpawner.makeHandle({ ...child, stderr: Stream.empty });
  return ChildProcessSpawner.make(() => Effect.succeed(started));
}, Effect.provide(WorkerProcessSpawner.layerCommands));
