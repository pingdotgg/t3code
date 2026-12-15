import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { clearStaleGpuCaches, resolveUserDataPath } from "./DesktopUserData.ts";
import { resolveDesktopBaseDir, resolveDesktopStateDir } from "./DesktopStatePaths.ts";

it.effect("uses only the Factory profile and never imports legacy Windows credential state", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({
      prefix: "infinitearch-factory-profile-",
    });
    const destination = path.join(directory, "infinitearch-factory");
    const state = '{"os_crypt":{"encrypted_key":"test-encrypted-key"}}';
    const historicalNames = ["t3code", "t3code-v2", "T3 Code (Dev)", "t3code-dev"];
    for (const legacyName of historicalNames) {
      const legacy = path.join(directory, legacyName);
      yield* fs.makeDirectory(legacy, { recursive: true });
      yield* fs.writeFileString(path.join(legacy, "Local State"), state);
    }
    const resolved = yield* resolveUserDataPath({
      appDataDirectory: directory,
      isDevelopment: false,
      platform: "win32",
    });
    assert.equal(resolved, destination);
    assert.isFalse(historicalNames.includes(path.basename(resolved)));
    const development = yield* resolveUserDataPath({
      appDataDirectory: directory,
      isDevelopment: true,
      platform: "win32",
    });
    assert.equal(development, path.join(directory, "infinitearch-factory-dev"));
    assert.isFalse(historicalNames.includes(path.basename(development)));
    const baseDir = resolveDesktopBaseDir({
      homeDirectory: "/Users/alice",
      joinPath: (...segments) => segments.join("/"),
      t3Home: Option.none(),
    });
    assert.equal(baseDir, "/Users/alice/.infinitearch-factory");
    assert.notEqual(baseDir, "/Users/alice/.t3");
    assert.equal(
      resolveDesktopStateDir({
        baseDir,
        isDevelopment: true,
        joinPath: (...segments) => segments.join("/"),
        t3Home: Option.none(),
      }),
      "/Users/alice/.infinitearch-factory/dev",
    );
    assert.notEqual(
      resolveDesktopStateDir({
        baseDir,
        isDevelopment: true,
        joinPath: (...segments) => segments.join("/"),
        t3Home: Option.none(),
      }),
      "/Users/alice/.t3/dev",
    );
    const source = yield* fs.readFileString(
      path.join(process.cwd(), "apps/desktop/src/app/DesktopUserData.ts"),
    );
    for (const legacyName of historicalNames) {
      assert.notInclude(source, legacyName);
    }
    assert.isFalse(yield* fs.exists(path.join(destination, "Local State")));
    yield* resolveUserDataPath({
      appDataDirectory: directory,
      isDevelopment: false,
      platform: "win32",
    });
    assert.isFalse(yield* fs.exists(path.join(destination, "Local State")));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const gpuCacheDirectories = [
  "GPUCache",
  "GrShaderCache",
  "ShaderCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
  "GPUPersistentCache",
];

it.effect.each([{ profile: "written by Electron 44.10.0", marker: "44.10.0" }])(
  "clears GPU caches $profile once when Electron 44.10.1 starts",
  ({ marker }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const userDataPath = yield* fs.makeTempDirectoryScoped({ prefix: "t3-v2-gpu-cache-" });
      for (const name of gpuCacheDirectories) {
        yield* fs.makeDirectory(path.join(userDataPath, name), { recursive: true });
        yield* fs.writeFileString(path.join(userDataPath, name, "data_0"), "44.10.0 shaders");
      }
      yield* fs.makeDirectory(path.join(userDataPath, "Local Storage"), { recursive: true });
      yield* fs.writeFileString(path.join(userDataPath, "Local Storage", "LOCK"), "profile");
      yield* fs.writeFileString(path.join(userDataPath, "Local State"), "profile");
      if (marker !== undefined) {
        yield* fs.writeFileString(path.join(userDataPath, "gpu-cache-electron-version"), marker);
      }

      yield* clearStaleGpuCaches({ userDataPath, electronVersion: "44.10.1" });

      const survivingCaches: Array<string> = [];
      for (const name of gpuCacheDirectories) {
        if (yield* fs.exists(path.join(userDataPath, name))) survivingCaches.push(name);
      }
      assert.deepStrictEqual(survivingCaches, []);
      assert.equal(
        yield* fs.readFileString(path.join(userDataPath, "Local Storage", "LOCK")),
        "profile",
      );
      assert.equal(yield* fs.readFileString(path.join(userDataPath, "Local State")), "profile");

      yield* fs.makeDirectory(path.join(userDataPath, "GPUCache"));
      yield* fs.writeFileString(path.join(userDataPath, "GPUCache", "data_0"), "44.10.1 shaders");
      yield* clearStaleGpuCaches({ userDataPath, electronVersion: "44.10.1" });
      assert.equal(
        yield* fs.readFileString(path.join(userDataPath, "GPUCache", "data_0")),
        "44.10.1 shaders",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
