import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ExternalBrowserInstaller from "./ExternalBrowserInstaller.ts";

const manifest = (version: string) =>
  JSON.stringify({ name: "T3 Code", version: "0.2.0", version_name: version });

it.effect("keeps only the folders T3 installed at the version the server ships", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { baseDir } = yield* ServerConfig.ServerConfig;
    const shipped = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-extension-build-" });
    const build = (version: string) =>
      Effect.gen(function* () {
        for (const target of ["chromium", "firefox"]) {
          yield* fileSystem.makeDirectory(path.join(shipped, target), { recursive: true });
          yield* fileSystem.writeFileString(
            path.join(shipped, target, "manifest.json"),
            manifest(version),
          );
          yield* fileSystem.writeFileString(path.join(shipped, target, "background.js"), version);
        }
      });
    const installed = (target: string, file: string) =>
      fileSystem
        .readFileString(path.join(baseDir, "browser-extension", target, file))
        .pipe(Effect.orElseSucceed(() => null));

    yield* build("0.2.0-old");
    const run = Effect.gen(function* () {
      const installer = yield* ExternalBrowserInstaller.ExternalBrowserInstaller;
      yield* installer.install("chromium");
      // A folder T3 did not write: no marker.
      const userFolder = path.join(baseDir, "browser-extension", "firefox");
      yield* fileSystem.makeDirectory(userFolder, { recursive: true });
      yield* fileSystem.writeFileString(path.join(userFolder, "manifest.json"), manifest("mine"));
      assert.strictEqual(yield* installer.installedVersion, "0.2.0-old");

      // Same version: nothing is copied, so a file left in the folder stays.
      yield* fileSystem.writeFileString(
        path.join(baseDir, "browser-extension", "chromium", "left.txt"),
        "",
      );
      yield* installer.syncInstalled;
      assert.strictEqual(yield* installed("chromium", "left.txt"), "");

      yield* build("0.2.0-new");
      yield* installer.syncInstalled;
      assert.strictEqual(yield* installed("chromium", "background.js"), "0.2.0-new");
      assert.isNull(yield* installed("chromium", "left.txt"));
      assert.strictEqual(yield* installer.installedVersion, "0.2.0-new");
      assert.strictEqual(yield* installed("firefox", "manifest.json"), manifest("mine"));
      assert.deepStrictEqual(
        (yield* fileSystem.readDirectory(path.join(baseDir, "browser-extension"))).toSorted(),
        ["chromium", "firefox"],
      );
    });
    yield* run.pipe(Effect.provide(ExternalBrowserInstaller.layerTest(shipped)));
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-extension-install-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);
