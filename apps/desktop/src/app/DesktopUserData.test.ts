import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { clearStaleGpuCaches, resolveUserDataPath } from "./DesktopUserData.ts";

it.effect.each(["t3code", "T3 Code (Alpha)"])(
  "preserves Windows credential keys from %s without copying browser databases",
  (sourceName) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-v2-profile-" });
      const source = path.join(directory, sourceName);
      const destination = path.join(directory, "t3code-v2");
      const state = '{"os_crypt":{"encrypted_key":"test-encrypted-key"}}';
      yield* fs.makeDirectory(path.join(directory, "T3 Code (Alpha)"), { recursive: true });
      yield* fs.makeDirectory(path.join(source, "IndexedDB"), { recursive: true });
      yield* fs.writeFileString(path.join(source, "Local State"), state);
      yield* fs.writeFileString(path.join(source, "IndexedDB", "LOCK"), "V1 owns this database");
      yield* resolveUserDataPath({
        appDataDirectory: directory,
        homeDirectory: "/Users/alice",
        baseDir: "/Users/alice/.t3",
        isDevelopment: false,
        platform: "win32",
      });
      assert.equal(yield* fs.readFileString(path.join(destination, "Local State")), state);
      assert.equal(yield* fs.readFileString(path.join(source, "Local State")), state);
      assert.isFalse(yield* fs.exists(path.join(destination, "IndexedDB")));
      yield* fs.writeFileString(path.join(destination, "Local State"), "existing V2 state");
      yield* resolveUserDataPath({
        appDataDirectory: directory,
        homeDirectory: "/Users/alice",
        baseDir: "/Users/alice/.t3",
        isDevelopment: false,
        platform: "win32",
      });
      assert.equal(
        yield* fs.readFileString(path.join(destination, "Local State")),
        "existing V2 state",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("gives each packaged T3CODE_HOME its own profile and keeps the default one", () =>
  Effect.gen(function* () {
    const input = {
      appDataDirectory: "/Users/alice/Library/Application Support",
      homeDirectory: "/Users/alice",
      isDevelopment: false,
      platform: "darwin",
    } as const;
    const resolve = (baseDir: string) => resolveUserDataPath({ ...input, baseDir });

    assert.equal(
      yield* resolve("/Users/alice/.t3/"),
      "/Users/alice/Library/Application Support/t3code-v2",
    );
    const work = yield* resolve("/Users/alice/.t3-work");
    assert.match(work, /\/t3code-v2-t3-work-[0-9a-f]{8}$/);
    assert.notEqual(work, yield* resolve("/Users/bob/.t3-work"));
    assert.match(
      yield* resolve(`/Users/alice/${"a".repeat(240)}`),
      new RegExp(`/t3code-v2-${"a".repeat(32)}-[0-9a-f]{8}$`),
    );
    assert.equal(
      yield* resolveUserDataPath({
        ...input,
        baseDir: "/Users/alice/.t3-work",
        isDevelopment: true,
      }),
      "/Users/alice/Library/Application Support/t3code-dev",
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ignores Windows path case when choosing the profile", () =>
  Effect.gen(function* () {
    const resolve = (baseDir: string) =>
      resolveUserDataPath({
        appDataDirectory: "/nonexistent-app-data",
        homeDirectory: "C:/Users/alice",
        baseDir,
        isDevelopment: false,
        platform: "win32",
      });
    assert.equal(yield* resolve("c:/users/alice/.t3"), "/nonexistent-app-data/t3code-v2");
    assert.equal(yield* resolve("C:/work"), yield* resolve("c:/work"));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("keeps the shared Windows credential key for a custom T3CODE_HOME", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-home-profile-" });
    const sharedState = '{"os_crypt":{"encrypted_key":"v2-key"}}';
    yield* fs.makeDirectory(path.join(directory, "t3code-v2"), { recursive: true });
    yield* fs.makeDirectory(path.join(directory, "t3code"), { recursive: true });
    yield* fs.writeFileString(path.join(directory, "t3code-v2", "Local State"), sharedState);
    yield* fs.writeFileString(path.join(directory, "t3code", "Local State"), "v1 key");
    const profile = yield* resolveUserDataPath({
      appDataDirectory: directory,
      homeDirectory: "C:\\Users\\alice",
      baseDir: path.join(directory, "work-home"),
      isDevelopment: false,
      platform: "win32",
    });
    assert.notEqual(profile, path.join(directory, "t3code-v2"));
    assert.equal(yield* fs.readFileString(path.join(profile, "Local State")), sharedState);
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
