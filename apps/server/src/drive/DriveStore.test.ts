import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as DriveStore from "./DriveStore.ts";

const layerTest = DriveStore.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3code-drive-" })),
  Layer.provideMerge(NodeServices.layer),
);

it.layer(layerTest)("DriveStore", (it) => {
  describe("files", () => {
    it.effect("writes, lists, reads and deletes inside a scope", () =>
      Effect.gen(function* () {
        const drive = yield* DriveStore.DriveStore;
        yield* drive.writeFile({ scope: "personal", path: "memory/rules.md", contents: "# Rules" });

        const listed = yield* drive.listFiles({ scope: "personal", includeText: true });
        expect(listed.files.map((file) => [file.path, file.text])).toEqual([
          ["memory/rules.md", "# Rules"],
        ]);
        const summary = yield* drive.summary;
        expect(summary.scopes.map((scope) => [scope.scope, scope.fileCount])).toEqual([
          ["personal", 1],
        ]);

        yield* drive.deleteFile({ scope: "personal", path: "memory/rules.md" });
        const fileSystem = yield* FileSystem.FileSystem;
        expect(yield* fileSystem.exists(`${listed.path}/memory`)).toBe(false);
      }),
    );

    it.effect("refuses paths and links that leave the scope", () =>
      Effect.gen(function* () {
        const drive = yield* DriveStore.DriveStore;
        const escaped = yield* drive
          .writeFile({ scope: "personal", path: "../outside.md", contents: "x" })
          .pipe(Effect.flip);
        expect(escaped.failure).toBe("invalid_path");

        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { path: scopePath } = yield* drive.listFiles({ scope: "linked" });
        const outside = yield* fileSystem.makeTempDirectoryScoped();
        yield* fileSystem.writeFileString(path.join(outside, "secret.txt"), "secret");
        yield* fileSystem.makeDirectory(scopePath, { recursive: true });
        yield* fileSystem.symlink(outside, path.join(scopePath, "out"));
        const listed = yield* drive.listFiles({ scope: "linked", includeText: true });
        expect(listed.files).toEqual([]);
        const linked = yield* drive
          .readFile({ scope: "linked", path: "out/secret.txt" })
          .pipe(Effect.flip);
        expect(linked.failure).toBe("invalid_path");
      }),
    );
  });
});
