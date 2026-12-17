#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* path.fromFileUrl(new URL("../", import.meta.url));
  const source = path.join(root, "dist/federation/web");
  yield* fs.stat(path.join(source, "mf-manifest.json"));
  const destination = path.resolve(root, "../../apps/web/public/federation/fixture");
  const parent = path.dirname(destination);
  yield* fs.makeDirectory(parent, { recursive: true });
  const temporary = yield* fs.makeTempDirectoryScoped({
    directory: parent,
    prefix: ".fixture-stage-",
  });
  const staged = path.join(temporary, "fixture");
  yield* fs.copy(source, staged);
  yield* fs.remove(destination, { recursive: true, force: true });
  yield* fs.rename(staged, destination);
}).pipe(Effect.scoped, Effect.provide(NodeServices.layer), NodeRuntime.runMain);
