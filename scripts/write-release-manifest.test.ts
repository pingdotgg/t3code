import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CliReleaseManifest } from "@t3tools/shared/cliRelease";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { writeReleaseManifest } from "./write-release-manifest.ts";

const decodeManifest = Schema.decodeEffect(Schema.fromJsonString(CliReleaseManifest));

it.layer(NodeServices.layer)("write-release-manifest", (it) => {
  it.effect("writes the version and the server's newest database migration", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "release-manifest-" });
      const output = path.join(dir, "release-assets", "release-manifest.json");
      yield* writeReleaseManifest({ version: "1.2.3", output });
      const manifest = yield* decodeManifest(yield* fs.readFileString(output));
      assert.strictEqual(manifest.version, "1.2.3");
      assert.isAbove(manifest.databaseMigration, 0);
    }).pipe(Effect.scoped),
  );
});
