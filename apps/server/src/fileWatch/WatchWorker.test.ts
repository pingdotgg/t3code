import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const preload = new URL("./testFixtures/blockedWatchClose.cjs", import.meta.url).pathname;
const releaseWatches = new URL("./testFixtures/releaseWatches.ts", import.meta.url).pathname;

it.live("a directory watch whose close blocks its thread does not block the server thread", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const root = yield* fs.makeTempDirectoryScoped();
    const gate = path.join(root, "gate");
    const log = path.join(root, "closes.ndjson");

    // The child's close() waits for the gate, which only a running server thread can open.
    const child = yield* spawner.spawn(
      ChildProcess.make(process.execPath, ["-r", preload, releaseWatches, root], {
        env: { WATCH_CLOSE_GATE: gate, WATCH_CLOSE_LOG: log },
        extendEnv: true,
      }),
    );
    const stderr = yield* child.stderr.pipe(Stream.decodeText(), Stream.mkString);
    expect({ code: yield* child.exitCode, stderr }).toEqual({ code: 0, stderr: "" });

    const closes = (yield* fs.readFileString(log))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { thread: string; open: boolean });
    expect(closes.map(({ open }) => open)).toEqual([true, true]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
