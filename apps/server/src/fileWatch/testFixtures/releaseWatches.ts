// @effect-diagnostics nodeBuiltinImport:off processEnvInEffect:off - a child process reads its fixture paths from its environment.
// Run by WatchWorker.test.ts under blockedWatchClose.cjs: opens two directory watches through the
// server's platform services, releases them, and opens the gate once the main thread is running
// again. It exits when both closes have reported.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";

import { layerNodeServices } from "../WatchWorker.ts";

const WATCHES = 2;
const gate = process.env.WATCH_CLOSE_GATE ?? "";
const log = process.env.WATCH_CLOSE_LOG ?? "";
const root = process.argv[2] ?? "";

const reported = () => (NodeFS.existsSync(log) ? NodeFS.readFileSync(log, "utf8").split("\n") : []);

const releaseWatches = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const watches = yield* Effect.forEach(
    Array.from({ length: WATCHES }, (_, i) => i),
    (index) =>
      Effect.gen(function* () {
        const directory = NodePath.join(root, `watched-${index}`);
        yield* fs.makeDirectory(directory);
        const ready = yield* Deferred.make<void>();
        const fiber = yield* fs
          .watch(directory, { onReady: () => Deferred.doneUnsafe(ready, Exit.void) })
          .pipe(Stream.runDrain, Effect.forkChild);
        yield* Deferred.await(ready);
        return fiber;
      }),
  );
  yield* Effect.forEach(watches, Fiber.interrupt, { discard: true });
  NodeFS.writeFileSync(gate, "");
  while (reported().filter(Boolean).length < WATCHES) yield* Effect.sleep("10 millis");
});

await Effect.runPromise(
  releaseWatches.pipe(
    Effect.scoped,
    Effect.provide(layerNodeServices),
    Effect.provideService(HostProcess.Platform, "darwin"),
  ),
);
// A worker still blocked in a close would keep the process alive.
process.exit(0);
