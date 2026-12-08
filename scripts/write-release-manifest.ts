#!/usr/bin/env node
// Writes the release-manifest.json asset that server release lookups read for track switches.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";

import { CLI_RELEASE_MANIFEST_FILE, CliReleaseManifest } from "@t3tools/shared/cliRelease";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";

const encodeManifest = Schema.encodeEffect(fromJsonStringPretty(CliReleaseManifest));

/** Highest server migration id, from the `NNN_Name.ts` files the server registers. */
export const latestServerMigrationId = Effect.fn("latestServerMigrationId")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* path.fromFileUrl(
    new URL("../apps/server/src/persistence/Migrations/", import.meta.url),
  );
  const ids = (yield* fs.readDirectory(dir)).flatMap((name) => {
    const id = /^(\d+)_\w+\.ts$/.exec(name)?.[1];
    return id === undefined ? [] : [Number(id)];
  });
  return Math.max(0, ...ids);
});

export const writeReleaseManifest = Effect.fn("writeReleaseManifest")(function* (input: {
  readonly version: string;
  readonly output: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const manifest = { version: input.version, databaseMigration: yield* latestServerMigrationId() };
  yield* fs.makeDirectory(path.dirname(input.output), { recursive: true });
  yield* fs.writeFileString(input.output, `${yield* encodeManifest(manifest)}\n`);
  yield* Effect.log(`[release-manifest] Wrote ${input.output}`, manifest);
  return manifest;
});

const command = Command.make(
  "write-release-manifest",
  {
    version: Flag.String("version").pipe(Flag.withDescription("Exact release version.")),
    output: Flag.String("output").pipe(Flag.withDefault(CLI_RELEASE_MANIFEST_FILE)),
  },
  writeReleaseManifest,
).pipe(Command.withDescription(`Write the ${CLI_RELEASE_MANIFEST_FILE} release asset.`));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(Layer.mergeAll(Logger.layer([Logger.consolePretty()]), NodeServices.layer)),
    NodeRuntime.runMain,
  );
}
