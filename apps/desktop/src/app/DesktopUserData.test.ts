import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopLegacyLocalStorage from "./DesktopLegacyLocalStorage.ts";
import {
  clearStaleGpuCaches,
  listActivePackagedInstances,
  recordActivePackagedInstance,
  removeActivePackagedInstance,
  resolveUserDataPath,
  V1_LOCAL_STORAGE_MARKER,
  V2_LOCAL_STORAGE_MIGRATION_MARKER,
} from "./DesktopUserData.ts";

const CRC32C_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index++) {
    let crc = index;
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0x82f63b78 : crc >>> 1;
    table[index] = crc >>> 0;
  }
  return table;
})();

const maskCrc32c = (bytes: Uint8Array): number => {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC32C_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  crc = (crc ^ 0xffffffff) >>> 0;
  return ((((crc >>> 15) | (crc << 17)) >>> 0) + 0xa282ead8) >>> 0;
};

const encodeVarint = (value: number): number[] => {
  const out: number[] = [];
  let remaining = value;
  while (remaining >= 0x80) {
    out.push((remaining & 0x7f) | 0x80);
    remaining = Math.floor(remaining / 128);
  }
  out.push(remaining);
  return out;
};

const encodeLogRecord = (payload: Uint8Array): Uint8Array => {
  const typeAndPayload = new Uint8Array(1 + payload.length);
  typeAndPayload[0] = 1;
  typeAndPayload.set(payload, 1);
  const record = new Uint8Array(7 + payload.length);
  const crc = maskCrc32c(typeAndPayload);
  record[0] = crc & 0xff;
  record[1] = (crc >>> 8) & 0xff;
  record[2] = (crc >>> 16) & 0xff;
  record[3] = (crc >>> 24) & 0xff;
  record[4] = payload.length & 0xff;
  record[5] = (payload.length >>> 8) & 0xff;
  record.set(typeAndPayload, 6);
  return record;
};

const writeLevelDbLocalStorage = (
  directory: string,
  origin: string,
  entries: Readonly<Record<string, string>>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.makeDirectory(directory, { recursive: true });
    yield* fs.writeFileString(path.join(directory, "CURRENT"), "MANIFEST-000001\n");
    // Tags 2 (logNumber=1), 3 (nextFileNumber=2), 4 (lastSequence=1).
    const manifestPayload = new Uint8Array([2, 1, 3, 2, 4, 1]);
    yield* fs.writeFile(path.join(directory, "MANIFEST-000001"), encodeLogRecord(manifestPayload));

    const pairs = Object.entries(entries);
    const batchBytes: number[] = [1, 0, 0, 0, 0, 0, 0, 0, pairs.length, 0, 0, 0];
    for (const [key, value] of pairs) {
      const keyBytes = Buffer.concat([
        Buffer.from(`_${origin}\u0000`, "latin1"),
        Buffer.from([1]),
        Buffer.from(key, "latin1"),
      ]);
      const valueBytes = Buffer.concat([Buffer.from([1]), Buffer.from(value, "latin1")]);
      batchBytes.push(1, ...encodeVarint(keyBytes.length), ...keyBytes);
      batchBytes.push(...encodeVarint(valueBytes.length), ...valueBytes);
    }
    yield* fs.writeFile(
      path.join(directory, "000001.log"),
      encodeLogRecord(new Uint8Array(batchBytes)),
    );
  });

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
        isDevelopment: false,
        platform: "win32",
      });
      assert.equal(yield* fs.readFileString(path.join(destination, "Local State")), state);
      assert.equal(yield* fs.readFileString(path.join(source, "Local State")), state);
      assert.isFalse(yield* fs.exists(path.join(destination, "IndexedDB")));
      yield* fs.writeFileString(path.join(destination, "Local State"), "existing V2 state");
      yield* resolveUserDataPath({
        appDataDirectory: directory,
        isDevelopment: false,
        platform: "win32",
      });
      assert.equal(
        yield* fs.readFileString(path.join(destination, "Local State")),
        "existing V2 state",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("isolates packaged userData profiles per non-default T3CODE_HOME", () =>
  Effect.gen(function* () {
    const appDataDirectory = "/Users/alice/Library/Application Support";
    const homeDirectory = "/Users/alice";
    const defaultResolved = yield* resolveUserDataPath({
      appDataDirectory,
      homeDirectory,
      baseDir: "/Users/alice/.t3/",
      isDevelopment: false,
      platform: "darwin",
    });
    assert.equal(defaultResolved, `${appDataDirectory}/t3code-v2`);

    const workA = yield* resolveUserDataPath({
      appDataDirectory,
      homeDirectory,
      baseDir: "/Users/alice/.t3-work",
      isDevelopment: false,
      platform: "darwin",
    });
    const workATrailing = yield* resolveUserDataPath({
      appDataDirectory,
      homeDirectory,
      baseDir: "/Users/alice/.t3-work/",
      isDevelopment: false,
      platform: "darwin",
    });
    const workB = yield* resolveUserDataPath({
      appDataDirectory,
      homeDirectory,
      baseDir: "/Users/alice/other/.t3-work",
      isDevelopment: false,
      platform: "darwin",
    });
    const nonAscii = yield* resolveUserDataPath({
      appDataDirectory,
      homeDirectory,
      baseDir: "/Users/alice/日本語",
      isDevelopment: false,
      platform: "darwin",
    });
    // Previously collided under an 8-hex-char SHA-256 truncation (both hashed to ea962a04).
    const collisionA = yield* resolveUserDataPath({
      appDataDirectory,
      homeDirectory,
      baseDir: "/Users/alice/t3-parent-3517/.t3-work",
      isDevelopment: false,
      platform: "darwin",
    });
    const collisionB = yield* resolveUserDataPath({
      appDataDirectory,
      homeDirectory,
      baseDir: "/Users/alice/t3-parent-23317/.t3-work",
      isDevelopment: false,
      platform: "darwin",
    });

    assert.match(workA, /\/t3code-v2-t3-work-[0-9a-f]{20}$/);
    assert.equal(workA, workATrailing);
    assert.notEqual(workA, workB);
    assert.match(nonAscii, /\/t3code-v2-[0-9a-f]{20}$/);
    assert.notEqual(collisionA, collisionB);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodePath.layerPosix,
        FileSystem.layerNoop({ exists: () => Effect.succeed(false) }),
      ),
    ),
  ),
);

it.effect("normalizes packaged Windows T3CODE_HOME paths case-insensitively", () =>
  Effect.gen(function* () {
    const appDataDirectory = "C:\\Users\\Alice\\AppData\\Roaming";
    const homeDirectory = "C:\\Users\\Alice";
    const defaultResolved = yield* resolveUserDataPath({
      appDataDirectory,
      homeDirectory,
      baseDir: "c:/users/alice/.t3/",
      isDevelopment: false,
      platform: "win32",
    });
    assert.equal(defaultResolved, `${appDataDirectory}\\t3code-v2`);

    const upper = yield* resolveUserDataPath({
      appDataDirectory,
      homeDirectory,
      baseDir: "C:\\Users\\Alice\\Work",
      isDevelopment: false,
      platform: "win32",
    });
    const lower = yield* resolveUserDataPath({
      appDataDirectory,
      homeDirectory,
      baseDir: "c:/users/alice/work/",
      isDevelopment: false,
      platform: "win32",
    });
    assert.match(upper, /\\t3code-v2-work-[0-9a-f]{20}$/);
    assert.equal(upper, lower);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodePath.layerWin32,
        FileSystem.layerNoop({ exists: () => Effect.succeed(false) }),
      ),
    ),
  ),
);

it.effect("seeds Windows Local State for a custom T3CODE_HOME from t3code-v2 first", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-v2-custom-home-" });
    const homeDirectory = path.join(directory, "home");
    const customBaseDir = path.join(directory, "custom-home");
    yield* fs.makeDirectory(path.join(directory, "t3code-v2", "IndexedDB"), { recursive: true });
    yield* fs.makeDirectory(path.join(directory, "T3 Code (Alpha)"), { recursive: true });
    yield* fs.writeFileString(path.join(directory, "t3code-v2", "Local State"), "v2-state");
    yield* fs.writeFileString(path.join(directory, "t3code-v2", "IndexedDB", "LOCK"), "locked");
    yield* fs.writeFileString(
      path.join(directory, "T3 Code (Alpha)", "Local State"),
      "alpha-state",
    );

    const customProfile = yield* resolveUserDataPath({
      appDataDirectory: directory,
      homeDirectory,
      baseDir: customBaseDir,
      isDevelopment: false,
      platform: "win32",
    });
    assert.equal(yield* fs.readFileString(path.join(customProfile, "Local State")), "v2-state");
    assert.isFalse(yield* fs.exists(path.join(customProfile, "IndexedDB")));

    // Falls back to legacy Local State when t3code-v2/Local State is absent.
    yield* fs.remove(path.join(directory, "t3code-v2"), { recursive: true });
    const fallbackProfile = yield* resolveUserDataPath({
      appDataDirectory: directory,
      homeDirectory,
      baseDir: path.join(directory, "fallback-home"),
      isDevelopment: false,
      platform: "win32",
    });
    assert.equal(
      yield* fs.readFileString(path.join(fallbackProfile, "Local State")),
      "alpha-state",
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "migrates existing custom-home renderer data from t3code-v2 while skipping caches and locks",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-v2-migrate-" });
      const homeDirectory = path.join(directory, "home");
      const customBaseDir = path.join(directory, "custom-home");
      const customStateDir = path.join(customBaseDir, "userdata");
      const defaultProfile = path.join(directory, "t3code-v2");

      yield* fs.makeDirectory(customStateDir, { recursive: true });
      yield* fs.writeFileString(path.join(customStateDir, "desktop-settings.json"), "{}");

      yield* fs.makeDirectory(path.join(defaultProfile, "Local Storage", "leveldb"), {
        recursive: true,
      });
      yield* fs.makeDirectory(path.join(defaultProfile, "IndexedDB", "t3.indexeddb"), {
        recursive: true,
      });
      yield* fs.makeDirectory(
        path.join(defaultProfile, "Partitions", "persist_t3code-preview-abc", "Network"),
        { recursive: true },
      );
      yield* fs.makeDirectory(
        path.join(defaultProfile, "Partitions", "persist_t3code-preview-abc", "Cache"),
        { recursive: true },
      );
      yield* fs.makeDirectory(path.join(defaultProfile, "GPUCache"), { recursive: true });
      yield* fs.writeFileString(path.join(defaultProfile, "Local State"), "v2-local-state");
      yield* fs.writeFileString(path.join(defaultProfile, "Preferences"), '{"theme":"dark"}');
      yield* fs.writeFileString(
        path.join(defaultProfile, "Local Storage", "leveldb", "000001.log"),
        "drafts",
      );
      yield* fs.writeFileString(path.join(defaultProfile, "Local Storage", "leveldb", "LOCK"), "");
      yield* fs.writeFileString(
        path.join(defaultProfile, "IndexedDB", "t3.indexeddb", "data"),
        "dpop",
      );
      yield* fs.writeFileString(
        path.join(defaultProfile, "Partitions", "persist_t3code-preview-abc", "Network", "Cookies"),
        "session-cookie",
      );
      yield* fs.writeFileString(
        path.join(
          defaultProfile,
          "Partitions",
          "persist_t3code-preview-abc",
          "t3code-certificate-approvals.json",
        ),
        "[]",
      );
      yield* fs.writeFileString(
        path.join(defaultProfile, "Partitions", "persist_t3code-preview-abc", "Cache", "blob"),
        "cache",
      );
      yield* fs.writeFileString(path.join(defaultProfile, "GPUCache", "shader"), "stale");
      // Stale SingletonLock for a dead PID does not block migration and is not copied.
      yield* fs.symlink("host-999999", path.join(defaultProfile, "SingletonLock"));

      const customProfile = yield* resolveUserDataPath({
        appDataDirectory: directory,
        homeDirectory,
        baseDir: customBaseDir,
        stateDir: customStateDir,
        isDevelopment: false,
        platform: "linux",
        isPidAlive: () => false,
      });

      assert.equal(
        yield* fs.readFileString(path.join(customProfile, "Local State")),
        "v2-local-state",
      );
      assert.equal(
        yield* fs.readFileString(path.join(customProfile, "Preferences")),
        '{"theme":"dark"}',
      );
      assert.equal(
        yield* fs.readFileString(
          path.join(customProfile, "Local Storage", "leveldb", "000001.log"),
        ),
        "drafts",
      );
      assert.equal(
        yield* fs.readFileString(path.join(customProfile, "IndexedDB", "t3.indexeddb", "data")),
        "dpop",
      );
      assert.equal(
        yield* fs.readFileString(
          path.join(
            customProfile,
            "Partitions",
            "persist_t3code-preview-abc",
            "Network",
            "Cookies",
          ),
        ),
        "session-cookie",
      );
      assert.isTrue(yield* fs.exists(path.join(customProfile, V1_LOCAL_STORAGE_MARKER)));
      assert.isFalse(yield* fs.exists(path.join(customProfile, "GPUCache")));
      assert.isFalse(yield* fs.exists(path.join(customProfile, "SingletonLock")));
      assert.isFalse(
        yield* fs.exists(path.join(customProfile, "Local Storage", "leveldb", "LOCK")),
      );
      assert.isFalse(
        yield* fs.exists(
          path.join(customProfile, "Partitions", "persist_t3code-preview-abc", "Cache"),
        ),
      );
      // Original t3code-v2 profile remains intact for ~/.t3.
      assert.equal(
        yield* fs.readFileString(path.join(defaultProfile, "Local State")),
        "v2-local-state",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "defers to lock-free V2 localStorage import when t3code-v2 is locked and leaves brand-new custom homes clean",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-v2-locked-migrate-" });
      const homeDirectory = path.join(directory, "home");
      const defaultProfile = path.join(directory, "t3code-v2");
      yield* fs.makeDirectory(path.join(defaultProfile, "Local Storage", "leveldb"), {
        recursive: true,
      });
      yield* fs.makeDirectory(path.join(defaultProfile, "IndexedDB"), { recursive: true });
      yield* fs.writeFileString(path.join(defaultProfile, "IndexedDB", "data"), "in-use");
      yield* fs.symlink("host-4242", path.join(defaultProfile, "SingletonLock"));

      // Existing custom home while t3code-v2 is locked by live PID 4242.
      const existingCustomBase = path.join(directory, "existing-custom");
      const existingCustomState = path.join(existingCustomBase, "userdata");
      yield* fs.makeDirectory(existingCustomState, { recursive: true });
      yield* fs.writeFileString(path.join(existingCustomState, "desktop-settings.json"), "{}");
      const lockedCustomProfile = yield* resolveUserDataPath({
        appDataDirectory: directory,
        homeDirectory,
        baseDir: existingCustomBase,
        stateDir: existingCustomState,
        isDevelopment: false,
        platform: "linux",
        isPidAlive: (pid) => pid === 4242,
      });
      assert.isFalse(yield* fs.exists(path.join(lockedCustomProfile, "IndexedDB")));
      assert.isTrue(
        yield* fs.exists(path.join(lockedCustomProfile, V2_LOCAL_STORAGE_MIGRATION_MARKER)),
      );

      // Brand-new custom home (no prior desktop state) starts clean without copying t3code-v2.
      const freshCustomBase = path.join(directory, "fresh-custom");
      const freshCustomProfile = yield* resolveUserDataPath({
        appDataDirectory: directory,
        homeDirectory,
        baseDir: freshCustomBase,
        stateDir: path.join(freshCustomBase, "userdata"),
        isDevelopment: false,
        platform: "linux",
        isPidAlive: () => false,
      });
      assert.isFalse(yield* fs.exists(freshCustomProfile));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "DesktopLegacyLocalStorage imports V2 localStorage on locked fallback and skips stale V1 for new custom profiles",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-legacy-ls-" });
      const origin = "t3code://app";
      yield* writeLevelDbLocalStorage(
        path.join(directory, "T3 Code (Alpha)", "Local Storage", "leveldb"),
        origin,
        { "t3code:theme": "stale-v1-theme" },
      );
      yield* writeLevelDbLocalStorage(
        path.join(directory, "t3code-v2", "Local Storage", "leveldb"),
        origin,
        { "t3code:theme": "current-v2-theme" },
      );

      const envLayer = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        appDataDirectory: directory,
        isDevelopment: false,
        platform: "linux",
      } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]);

      // 1. Custom profile marked for V2 lock-free fallback imports V2, not stale V1.
      const fallbackProfile = path.join(directory, "t3code-v2-work-0123456789abcdef0123");
      yield* fs.makeDirectory(fallbackProfile, { recursive: true });
      yield* fs.writeFileString(path.join(fallbackProfile, V2_LOCAL_STORAGE_MIGRATION_MARKER), "");
      const fallbackResult = yield* Effect.gen(function* () {
        const legacy = yield* DesktopLegacyLocalStorage.DesktopLegacyLocalStorage;
        yield* legacy.load(fallbackProfile);
        const taken = yield* legacy.take;
        yield* legacy.complete;
        return taken;
      }).pipe(Effect.provide(DesktopLegacyLocalStorage.layer.pipe(Layer.provide(envLayer))));
      assert.deepEqual(Option.getOrUndefined(fallbackResult), {
        "t3code:theme": "current-v2-theme",
      });
      assert.isTrue(yield* fs.exists(path.join(fallbackProfile, V1_LOCAL_STORAGE_MARKER)));
      assert.isFalse(
        yield* fs.exists(path.join(fallbackProfile, V2_LOCAL_STORAGE_MIGRATION_MARKER)),
      );

      // 2. Brand-new custom profile when t3code-v2 exists does not resurrect stale V1 data.
      const freshProfile = path.join(directory, "t3code-v2-fresh-fedcba9876543210fedc");
      yield* fs.makeDirectory(freshProfile, { recursive: true });
      const freshResult = yield* Effect.gen(function* () {
        const legacy = yield* DesktopLegacyLocalStorage.DesktopLegacyLocalStorage;
        yield* legacy.load(freshProfile);
        return yield* legacy.take;
      }).pipe(Effect.provide(DesktopLegacyLocalStorage.layer.pipe(Layer.provide(envLayer))));
      assert.isTrue(Option.isNone(freshResult));
      assert.isTrue(yield* fs.exists(path.join(freshProfile, V1_LOCAL_STORAGE_MARKER)));

      // 3. Direct V1 -> V2 custom profile (when t3code-v2 does not exist) still imports V1.
      yield* fs.remove(path.join(directory, "t3code-v2"), { recursive: true });
      const directUpgradeProfile = path.join(directory, "t3code-v2-direct-11112222333344445555");
      yield* fs.makeDirectory(directUpgradeProfile, { recursive: true });
      const directResult = yield* Effect.gen(function* () {
        const legacy = yield* DesktopLegacyLocalStorage.DesktopLegacyLocalStorage;
        yield* legacy.load(directUpgradeProfile);
        return yield* legacy.take;
      }).pipe(Effect.provide(DesktopLegacyLocalStorage.layer.pipe(Layer.provide(envLayer))));
      assert.deepEqual(Option.getOrUndefined(directResult), {
        "t3code:theme": "stale-v1-theme",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("tracks and prunes active packaged instances ordered by most recent focus", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-v2-instances-" });
    const defaultProfile = path.join(directory, "t3code-v2");
    const customProfile = path.join(directory, "t3code-v2-work-0123456789abcdef0123");
    yield* fs.makeDirectory(defaultProfile, { recursive: true });
    yield* fs.makeDirectory(customProfile, { recursive: true });
    yield* fs.symlink("host-1001", path.join(defaultProfile, "SingletonLock"));
    yield* fs.symlink("host-2002", path.join(customProfile, "SingletonLock"));

    yield* recordActivePackagedInstance({
      appDataDirectory: directory,
      userDataPath: defaultProfile,
      platform: "linux",
      pid: 1001,
      updatedAt: 1000,
    });
    yield* recordActivePackagedInstance({
      appDataDirectory: directory,
      userDataPath: customProfile,
      platform: "linux",
      pid: 2002,
      updatedAt: 2000,
    });
    // Dead PID and mismatched SingletonLock are pruned; out-of-directory paths are rejected.
    yield* recordActivePackagedInstance({
      appDataDirectory: directory,
      userDataPath: customProfile,
      platform: "linux",
      pid: 3003,
      updatedAt: 3000,
    });
    yield* fs.writeFileString(
      path.join(directory, "t3code-v2-instances", "4004.json"),
      JSON.stringify({ pid: 4004, userDataPath: "/tmp/evil", updatedAt: 4000 }),
    );

    const listed = yield* listActivePackagedInstances({
      appDataDirectory: directory,
      platform: "linux",
      currentPid: 9999,
      isPidAlive: (pid) => pid === 1001 || pid === 2002 || pid === 4004,
    });
    assert.deepEqual(listed, [
      { pid: 2002, userDataPath: customProfile, updatedAt: 2000 },
      { pid: 1001, userDataPath: defaultProfile, updatedAt: 1000 },
    ]);
    assert.isFalse(yield* fs.exists(path.join(directory, "t3code-v2-instances", "3003.json")));
    assert.isFalse(yield* fs.exists(path.join(directory, "t3code-v2-instances", "4004.json")));

    yield* removeActivePackagedInstance({ appDataDirectory: directory, pid: 2002 });
    const afterRemove = yield* listActivePackagedInstances({
      appDataDirectory: directory,
      platform: "linux",
      currentPid: 9999,
      isPidAlive: (pid) => pid === 1001 || pid === 2002,
    });
    assert.deepEqual(afterRemove, [{ pid: 1001, userDataPath: defaultProfile, updatedAt: 1000 }]);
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
