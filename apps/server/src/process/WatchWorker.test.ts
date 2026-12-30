import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as WatchWorker from "./WatchWorker.ts";

const layer = WatchWorker.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provide(Layer.succeed(HostProcess.Platform, "win32")),
);

it.live("reports a file's creation, update and removal in a folder that can then be deleted", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-watch-worker-" });
    const folder = path.join(root, "folder");
    const file = path.join(folder, "settings.json");
    yield* fs.makeDirectory(folder);
    const next = (tag: string, change: Effect.Effect<void, PlatformError.PlatformError>) =>
      Effect.gen(function* () {
        const ready = yield* Deferred.make<void>();
        const seen = yield* fs
          .watch(folder, { onReady: () => Deferred.doneUnsafe(ready, Exit.void) })
          .pipe(
            Stream.filter((event) => event._tag === tag && event.path === "settings.json"),
            Stream.runHead,
            Effect.forkChild,
          );
        yield* Deferred.await(ready);
        yield* change;
        return yield* Fiber.join(seen);
      });

    expect((yield* next("Create", fs.writeFileString(file, "{}")))._tag).toBe("Some");
    expect((yield* next("Update", fs.writeFileString(file, '{"a":1}')))._tag).toBe("Some");
    expect((yield* next("Remove", fs.remove(file)))._tag).toBe("Some");
    yield* fs.remove(folder);
    expect(yield* fs.exists(folder)).toBe(false);
  }).pipe(Effect.provide(layer)),
);
