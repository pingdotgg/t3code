import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as T3ProjectFileLoader from "./T3ProjectFileLoader.ts";

it.layer(NodeServices.layer)("T3ProjectFileLoader", (it) => {
  it.effect("returns none when reading the project file times out", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const started = yield* Deferred.make<void>();
      const hangingFileSystem = {
        ...fileSystem,
        readFileString: () =>
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
      };
      const loaderLayer = T3ProjectFileLoader.layer.pipe(
        Layer.provide(Layer.succeed(FileSystem.FileSystem, hangingFileSystem)),
        Layer.provide(Layer.succeed(Path.Path, path)),
      );
      const fiber = yield* Effect.gen(function* () {
        const loader = yield* T3ProjectFileLoader.T3ProjectFileLoader;
        return yield* Effect.forkChild(loader.load("/workspace/root"), {
          startImmediately: true,
        });
      }).pipe(Effect.provide(loaderLayer));
      yield* Deferred.await(started);
      yield* TestClock.adjust("5 seconds");
      assert.isTrue(Option.isNone(yield* Fiber.join(fiber)));
    }),
  );
});
