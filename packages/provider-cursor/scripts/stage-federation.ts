#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";

class GrokWebArtifactsMissing extends Schema.TaggedError<GrokWebArtifactsMissing>()(
  "GrokWebArtifactsMissing",
  { directory: Schema.String },
) {
  override get message(): string {
    return "Build the Grok web federation artifact before staging it.";
  }
}

const stageFederation = Effect.fn("stageGrokFederation")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const packageRoot = yield* path.fromFileUrl(new URL("../", import.meta.url));
  const source = path.join(packageRoot, "dist/federation/web");
  const manifest = yield* fs
    .stat(path.join(source, "mf-manifest.json"))
    .pipe(Effect.orElseSucceed(() => undefined));
  if (manifest?.type !== "File") {
    return yield* new GrokWebArtifactsMissing({ directory: source });
  }
  const destination = path.resolve(packageRoot, "../../apps/web/public/federation/grok");
  const parent = path.dirname(destination);
  yield* fs.makeDirectory(parent, { recursive: true });
  const scratch = yield* fs.makeTempDirectoryScoped({ directory: parent, prefix: ".grok-stage-" });
  const staged = path.join(scratch, "grok");
  // Finish the copy before replacing the previous generated artifact.
  yield* fs.copy(source, staged);
  yield* fs.remove(destination, { recursive: true, force: true });
  yield* fs.rename(staged, destination);
  yield* Console.log("Staged Grok web artifacts at apps/web/public/federation/grok.");
}, Effect.scoped);

const command = Command.make("stage-grok-federation", {}, stageFederation).pipe(
  Command.withDescription(
    "Stage the built Grok web artifact under the application's asset origin.",
  ),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
