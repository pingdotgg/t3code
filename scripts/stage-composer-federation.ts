#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Command from "effect/cli/Command";

export const stageComposerFederation = Effect.fn("stageComposerFederation")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* path.fromFileUrl(new URL("../", import.meta.url));
  const destinationRoot = path.join(root, "apps/web/public/federation");
  yield* fs.makeDirectory(destinationRoot, { recursive: true });
  const temporary = yield* fs.makeTempDirectoryScoped({
    directory: destinationRoot,
    prefix: ".composer-stage-",
  });
  const names = ["composer-layout", "draft-action"] as const;
  for (const name of names) {
    const source = path.join(root, `packages/plugin-${name}/dist/federation/web`);
    yield* fs.stat(path.join(source, "mf-manifest.json"));
    yield* fs.copy(source, path.join(temporary, name));
  }
  for (const name of names) {
    const destination = path.join(destinationRoot, name);
    yield* fs.remove(destination, { recursive: true, force: true });
    yield* fs.rename(path.join(temporary, name), destination);
  }
  yield* Console.log("Staged composer UI artifacts under the application's asset origin.");
}, Effect.scoped);

const command = Command.make("stage-composer-federation", {}, stageComposerFederation).pipe(
  Command.withDescription("Stage the independently built composer UI integration fixtures."),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
