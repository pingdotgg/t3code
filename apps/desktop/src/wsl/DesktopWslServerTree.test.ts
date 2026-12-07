import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopWslServerTree from "./DesktopWslServerTree.ts";

// Electron's asar-aware fs accepts a plain server.asar directory under Node for extraction checks.

const layerEnvironment = (input: {
  readonly baseDir: string;
  readonly resourcesPath: string;
  readonly appVersion?: string;
  readonly isPackaged?: boolean;
}) =>
  DesktopEnvironment.layer({
    dirname: "/repo/apps/desktop/src",
    homeDirectory: input.baseDir,
    platform: "win32",
    processArch: "x64",
    appVersion: input.appVersion ?? "1.2.3",
    appPath: "/repo",
    isPackaged: input.isPackaged ?? true,
    resourcesPath: input.resourcesPath,
    runningUnderArm64Translation: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        DesktopConfig.layerTest({
          T3CODE_HOME: input.baseDir,
          T3CODE_MODE: "desktop",
        }),
      ),
    ),
  );

const withTempDir = <A, E, R>(run: (tempDir: string) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const tempDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-wsl-server-tree-test-",
    });
    return yield* run(tempDir);
  });

const ensureWith = (input: {
  readonly baseDir: string;
  readonly resourcesPath: string;
  readonly appVersion?: string;
  readonly isPackaged?: boolean;
}) =>
  Effect.gen(function* () {
    const tree = yield* DesktopWslServerTree.DesktopWslServerTree;
    return yield* tree.ensure;
  }).pipe(
    Effect.provide(DesktopWslServerTree.layer.pipe(Layer.provideMerge(layerEnvironment(input)))),
  );

describe("DesktopWslServerTree", () => {
  it.effect("extracts an archive root into a version-keyed state directory", () =>
    withTempDir((tempDir) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const serverRoot = path.join(tempDir, "resources", "server.asar");
        yield* fileSystem.makeDirectory(path.join(serverRoot, "apps/server/dist"), {
          recursive: true,
        });
        yield* fileSystem.writeFileString(
          path.join(serverRoot, "apps/server/dist/bin.mjs"),
          "server-entry",
        );
        yield* fileSystem.makeDirectory(path.join(serverRoot, "node_modules/effect"), {
          recursive: true,
        });
        yield* fileSystem.writeFileString(
          path.join(serverRoot, "node_modules/effect/package.json"),
          "{}",
        );

        const result = yield* ensureWith({
          baseDir: tempDir,
          resourcesPath: path.join(tempDir, "resources"),
        });

        assert.isTrue(result.ok);
        const root = result.ok ? result.root : "";
        assert.include(root, path.join("wsl-server-tree", "1.2.3"));
        const entry = yield* fileSystem.readFileString(path.join(root, "apps/server/dist/bin.mjs"));
        assert.equal(entry, "server-entry");
        const dep = yield* fileSystem.exists(path.join(root, "node_modules/effect/package.json"));
        assert.isTrue(dep);
        const marker = yield* fileSystem.readFileString(
          path.join(root, "t3code-wsl-server-tree.json"),
        );
        assert.include(marker, '"version":"1.2.3"');
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("re-extracts when the app version changes", () =>
    withTempDir((tempDir) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const serverRoot = path.join(tempDir, "resources", "server.asar");
        yield* fileSystem.makeDirectory(path.join(serverRoot, "apps/server/dist"), {
          recursive: true,
        });
        yield* fileSystem.writeFileString(path.join(serverRoot, "apps/server/dist/bin.mjs"), "old");

        const first = yield* ensureWith({
          baseDir: tempDir,
          resourcesPath: path.join(tempDir, "resources"),
          appVersion: "1.2.3",
        });
        assert.isTrue(first.ok);

        yield* fileSystem.writeFileString(path.join(serverRoot, "apps/server/dist/bin.mjs"), "new");
        const second = yield* ensureWith({
          baseDir: tempDir,
          resourcesPath: path.join(tempDir, "resources"),
          appVersion: "1.2.4",
        });
        assert.isTrue(second.ok);
        const root = second.ok ? second.root : "";
        assert.include(root, "1.2.4");
        const entry = yield* fileSystem.readFileString(path.join(root, "apps/server/dist/bin.mjs"));
        assert.equal(entry, "new");
        const treeRoot = path.dirname(root);
        assert.isFalse(yield* fileSystem.exists(path.join(treeRoot, "1.2.3")));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("includes the native pstack pack in the extracted WSL server tree", () =>
    withTempDir((tempDir) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const resourcesPath = path.join(tempDir, "resources");
        yield* fs.makeDirectory(path.join(resourcesPath, "server.asar/apps/server/dist"), {
          recursive: true,
        });
        const files = [
          "pstack/pack.json",
          "pstack/content/roles.json",
          "pstack/content/skills/poteto-mode/scripts/bun.lock",
        ];
        for (const file of files) {
          yield* fs.makeDirectory(path.dirname(path.join(resourcesPath, file)), {
            recursive: true,
          });
          yield* fs.writeFileString(path.join(resourcesPath, file), file);
        }
        const result = yield* ensureWith({ baseDir: tempDir, resourcesPath });
        assert.isTrue(result.ok);
        for (const file of files) {
          assert.equal(
            yield* fs.readFileString(
              path.join(result.ok ? result.root : "", "apps/server/dist", file),
            ),
            file,
          );
        }
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});
