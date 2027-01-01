import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

/** Event loop turns `effect` waits for while each turn is busy for 5 ms. */
const countBusyTurns = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const block = new Int32Array(new SharedArrayBuffer(4));
    let turns = 0;
    let immediate = setImmediate(function spin() {
      turns++;
      Atomics.wait(block, 0, 0, 5);
      immediate = setImmediate(spin);
    });
    yield* effect.pipe(Effect.ensuring(Effect.sync(() => clearImmediate(immediate))));
    return turns;
  });

// Covers our patch of @effect/platform-node-shared, which has to survive Effect upgrades.
it.live.runIf(HostProcess.Platform.defaultValue() === "linux")(
  "FileSystem.realPath does not wait for the event loop once per folder",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs
        .makeTempDirectoryScoped({ prefix: "t3-real-path-" })
        .pipe(Effect.flatMap(fs.realPath));
      const deep = path.join(root, ...Array.from({ length: 40 }, () => "d"));
      yield* fs.makeDirectory(deep, { recursive: true });

      const found = yield* countBusyTurns(
        fs.realPath(deep).pipe(Effect.map((resolved) => assert.equal(resolved, deep))),
      );
      const missing = yield* countBusyTurns(
        fs.realPath(path.join(deep, "missing")).pipe(
          Effect.flip,
          Effect.map((error) => assert.equal(error.reason._tag, "NotFound")),
        ),
      );
      assert.isBelow(found, 10);
      assert.isBelow(missing, 10);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
