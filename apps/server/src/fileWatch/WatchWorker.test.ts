import type * as NodeWorkerThreads from "node:worker_threads";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { vi } from "vite-plus/test";

import { layerCliRuntime } from "../binCli.ts";
import { layerNodeServices } from "./WatchWorker.ts";

const started = vi.hoisted(() => [] as Array<NodeWorkerThreads.Worker>);
vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:worker_threads")>();
  return {
    ...actual,
    Worker: class extends actual.Worker {
      constructor(...args: ConstructorParameters<typeof actual.Worker>) {
        super(...args);
        started.push(this);
      }
    },
  };
});

const preload = new URL("./testFixtures/blockedWatchClose.cjs", import.meta.url).pathname;
const releaseWatches = new URL("./testFixtures/releaseWatches.ts", import.meta.url).pathname;

const watchDirectory = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped();
  const events = yield* Queue.unbounded<FileSystem.WatchEvent>();
  const armed = yield* Deferred.make<void>();
  const fiber = yield* fs
    .watch(directory, { onReady: () => Deferred.doneUnsafe(armed, Exit.void) })
    .pipe(
      Stream.runForEach((event) => Queue.offer(events, event)),
      Effect.forkScoped,
    );
  yield* Deferred.await(armed);
  const seen = (tag: FileSystem.WatchEvent["_tag"], name: string) =>
    Queue.take(events).pipe(
      Effect.repeat({ until: (event) => event._tag === tag && event.path === name }),
      Effect.asVoid,
    );
  return { fs, directory, fiber, seen };
});

it.live("a directory watch that blocks its thread on close does not block the server thread", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const root = yield* fs.makeTempDirectoryScoped();
    const gate = path.join(root, "gate");
    const log = path.join(root, "closes.ndjson");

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

const reportsEvents = (platform: NodeJS.Platform) =>
  Effect.gen(function* () {
    started.length = 0;
    const { fs, directory, seen } = yield* watchDirectory;
    const path = yield* Path.Path;
    yield* fs.writeFileString(path.join(directory, "a"), "one");
    yield* seen("Create", "a");
    yield* fs.writeFileString(path.join(directory, "a"), "two");
    yield* seen("Update", "a");
    yield* fs.remove(path.join(directory, "a"));
    yield* seen("Remove", "a");
    return started.length;
  }).pipe(
    Effect.scoped,
    Effect.provide(layerNodeServices),
    Effect.provideService(HostProcess.Platform, platform),
  );

it.live("reports creates, updates and removes from Node's own watch off macOS", () =>
  reportsEvents("linux").pipe(Effect.map((workers) => expect(workers).toBe(0))),
);

it.live("reports the same creates, updates and removes from the watch worker on macOS", () =>
  reportsEvents("darwin").pipe(Effect.map((workers) => expect(workers).toBe(1))),
);

it.live("a lost watch thread ends its watches and the next watch starts a new one", () =>
  Effect.gen(function* () {
    started.length = 0;
    const first = yield* watchDirectory;
    yield* Effect.promise(() => started[0]!.terminate());
    const lost = yield* Fiber.await(first.fiber);
    expect(Exit.isFailure(lost)).toBe(true);

    const second = yield* watchDirectory;
    yield* second.fs.writeFileString(`${second.directory}/b`, "one");
    yield* second.seen("Create", "b");
    expect(started).toHaveLength(2);
  }).pipe(
    Effect.scoped,
    Effect.provide(layerNodeServices),
    Effect.provideService(HostProcess.Platform, "darwin"),
  ),
);

it.live("the server's CLI runtime serves FileSystem.watch from the watch worker on macOS", () =>
  Effect.gen(function* () {
    started.length = 0;
    yield* watchDirectory;
    expect(started).toHaveLength(1);
  }).pipe(
    Effect.scoped,
    Effect.provide(layerCliRuntime),
    Effect.provideService(HostProcess.Platform, "darwin"),
  ),
);
