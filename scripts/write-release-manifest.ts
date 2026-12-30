#!/usr/bin/env node
// Writes release.json, which servers read to find a release and its database version.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import { CLI_RELEASE_MANIFEST_FILE } from "@t3tools/shared/cliRelease";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";

const encodeManifest = Schema.encodeEffect(
  fromJsonStringPretty(Schema.Struct({ version: Schema.String, databaseMigration: Schema.Int })),
);

const command = Command.make(
  "write-release-manifest",
  { version: Flag.String("version"), outputDir: Flag.String("output-dir") },
  Effect.fn("writeReleaseManifest")(function* ({ version, outputDir }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const migrations = yield* path.fromFileUrl(
      new URL("../apps/server/src/persistence/Migrations/", import.meta.url),
    );
    // Highest migration the server registers, from its `NNN_Name.ts` files.
    const ids = (yield* fs.readDirectory(migrations)).flatMap((name) => {
      const id = /^(\d+)_\w+\.ts$/.exec(name)?.[1];
      return id === undefined ? [] : [Number(id)];
    });
    const manifest = yield* encodeManifest({ version, databaseMigration: Math.max(...ids) });
    yield* fs.makeDirectory(outputDir, { recursive: true });
    yield* fs.writeFileString(path.join(outputDir, CLI_RELEASE_MANIFEST_FILE), `${manifest}\n`);
  }),
).pipe(Command.withDescription("Write the release.json that ships beside a release's archives."));

Command.run(command, { version: "0.0.0" }).pipe(
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain,
);
