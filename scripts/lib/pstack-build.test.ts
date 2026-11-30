import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { pstackContentHash, pstackPackEntries } from "@t3tools/pstack";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { stagePstackPack } from "./pstack-build.ts";

it.layer(NodeServices.layer)("stagePstackPack", (it) => {
  it.effect("ships owned runtime content without local dependencies or stale build files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-native-pstack-build-" });
      const sourceRoot = path.join(root, "source");
      const outputDir = path.join(root, "dist/pstack");
      const files = {
        "pack.json": JSON.stringify({
          schemaVersion: 1,
          version: "1.0.0",
          executables: ["skills/helper/run"],
        }),
        "content/skills/helper/SKILL.md": "---\nname: helper\n---\nRun the helper.\n",
        "content/skills/helper/run": "#!/bin/sh\nexit 0\n",
        "content/skills/helper/bun.lock": "lockfile\n",
        "content/skills/helper/node_modules/temporary/index.js": "dependency\n",
        "content/skills/statechart/scripts/test/corpus/chart.mmd": "fixture\n",
        "content/.gitignore": "node_modules/\n",
      };
      for (const [file, body] of Object.entries(files)) {
        const destination = path.join(sourceRoot, file);
        yield* fs.makeDirectory(path.dirname(destination), { recursive: true });
        yield* fs.writeFileString(destination, body);
      }
      yield* fs.makeDirectory(path.join(outputDir, "upstream"), { recursive: true });
      yield* fs.writeFileString(path.join(outputDir, "upstream/stale.md"), "old source");
      yield* stagePstackPack({ sourceRoot, outputDir });

      assert.equal(pstackContentHash(outputDir), pstackContentHash(sourceRoot));
      const paths = pstackPackEntries(outputDir).map(({ packPath }) => packPath);
      assert.deepEqual(paths.toSorted(), [
        "pack.json",
        "skills/helper/SKILL.md",
        "skills/helper/bun.lock",
        "skills/helper/run",
      ]);
      assert.isFalse(yield* fs.exists(path.join(outputDir, "upstream")));
      assert.isFalse(yield* fs.exists(path.join(outputDir, "content/skills/helper/node_modules")));
      assert.isFalse(
        yield* fs.exists(path.join(outputDir, "content/skills/statechart/scripts/test")),
      );
      assert.equal(
        yield* fs.readFileString(path.join(outputDir, "content/skills/helper/bun.lock")),
        "lockfile\n",
      );
      assert.equal(
        Number((yield* fs.stat(path.join(outputDir, "content/skills/helper/run"))).mode) & 0o111,
        0o111,
      );
    }).pipe(Effect.scoped),
  );
});
