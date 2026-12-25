import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopDpopKeyStore from "./DesktopDpopKeyStore.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

/** `osKey` models Electron's os_crypt key (null: no usable keyring). A relaunch is a new layer. */
const loadOrCreate = (baseDir: string, osKey: string | null) => {
  const prefix = `encrypted:${osKey}:`;
  const layerSafeStorage = Layer.succeed(ElectronSafeStorage.ElectronSafeStorage, {
    isEncryptionAvailable: Effect.succeed(osKey !== null),
    encryptString: (value) => Effect.succeed(textEncoder.encode(`${prefix}${value}`)),
    decryptString: (value) => {
      const decoded = textDecoder.decode(value);
      return decoded.startsWith(prefix)
        ? Effect.succeed(decoded.slice(prefix.length))
        : Effect.fail(
            new ElectronSafeStorage.ElectronSafeStorageDecryptError({ cause: new Error("key") }),
          );
    },
    selectedStorageBackend: Effect.succeedNone,
  } satisfies ElectronSafeStorage.ElectronSafeStorage["Service"]);
  const layerEnvironment = DesktopEnvironment.layer({
    dirname: "/repo/apps/desktop/src",
    homeDirectory: baseDir,
    platform: "darwin",
    processArch: "arm64",
    appVersion: "1.2.3",
    appPath: "/repo",
    isPackaged: true,
    resourcesPath: "/missing/resources",
    runningUnderArm64Translation: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(NodeServices.layer, DesktopConfig.layerTest({ T3CODE_HOME: baseDir })),
    ),
  );
  return Effect.gen(function* () {
    return yield* (yield* DesktopDpopKeyStore.DesktopDpopKeyStore).loadOrCreate;
  }).pipe(
    Effect.provide(
      DesktopDpopKeyStore.layer.pipe(
        Layer.provide(Layer.mergeAll(layerEnvironment, layerSafeStorage, NodeServices.layer)),
      ),
    ),
  );
};

const withBaseDir = <A, E>(
  use: (baseDir: string) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    return yield* use(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-desktop-dpop-key-test-" }),
    );
  }).pipe(Effect.provide(NodeServices.layer));

const stateFiles = Effect.fn(function* (baseDir: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return (yield* fileSystem.readDirectory(baseDir, { recursive: true })).filter((name) =>
    name.includes("dpop-key"),
  );
});

describe("DesktopDpopKeyStore", () => {
  it.effect("returns the same key after a relaunch and saves it encrypted", () =>
    withBaseDir(
      Effect.fn(function* (baseDir) {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const created = Option.getOrThrow(yield* loadOrCreate(baseDir, "a"));
        assert.deepStrictEqual(yield* loadOrCreate(baseDir, "a"), Option.some(created));
        const [file] = yield* stateFiles(baseDir);
        const contents = yield* fileSystem.readFileString(path.join(baseDir, file!));
        assert.include(textDecoder.decode(Buffer.from(contents, "base64")), "encrypted:a:");
      }),
    ),
  );

  it.effect("creates no key the OS cannot protect, and keeps a saved one it cannot read yet", () =>
    withBaseDir(
      Effect.fn(function* (baseDir) {
        assert.deepStrictEqual(yield* loadOrCreate(baseDir, null), Option.none());
        assert.deepStrictEqual(yield* stateFiles(baseDir), []);

        const created = yield* loadOrCreate(baseDir, "a");
        const locked = yield* loadOrCreate(baseDir, null).pipe(Effect.flip);
        assert.strictEqual(locked._tag, "DesktopDpopKeyLockedError");
        assert.deepStrictEqual(yield* loadOrCreate(baseDir, "a"), created);
      }),
    ),
  );

  it.effect("replaces a key the OS key no longer decrypts and keeps the old file", () =>
    withBaseDir(
      Effect.fn(function* (baseDir) {
        const lost = yield* loadOrCreate(baseDir, "a");
        const replaced = yield* loadOrCreate(baseDir, "b");
        assert.isTrue(Option.isSome(replaced));
        assert.notDeepEqual(replaced, lost);
        assert.deepStrictEqual(yield* loadOrCreate(baseDir, "b"), replaced);
        assert.lengthOf(yield* stateFiles(baseDir), 2);
      }),
    ),
  );
});
