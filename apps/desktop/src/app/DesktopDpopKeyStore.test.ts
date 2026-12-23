import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { computeDpopJwkThumbprint } from "@t3tools/shared/dpop";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopDpopKeyStore from "./DesktopDpopKeyStore.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

/** One app launch over `baseDir`. `osKey` models the OS key safeStorage encrypts with. */
const launch = (baseDir: string, options: { available?: boolean; osKey?: string } = {}) => {
  const prefix = `encrypted:${options.osKey ?? "a"}:`;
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
  const layerSafeStorage = Layer.succeed(ElectronSafeStorage.ElectronSafeStorage, {
    isEncryptionAvailable: Effect.succeed(options.available ?? true),
    encryptString: (value) => Effect.succeed(new TextEncoder().encode(prefix + value)),
    decryptString: (value) => {
      const text = new TextDecoder().decode(value);
      return text.startsWith(prefix)
        ? Effect.succeed(text.slice(prefix.length))
        : Effect.fail(
            new ElectronSafeStorage.ElectronSafeStorageDecryptError({ cause: "wrong key" }),
          );
    },
    selectedStorageBackend: Effect.succeedNone,
  });
  return DesktopDpopKeyStore.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(layerEnvironment, layerSafeStorage, NodeServices.layer)),
  );
};

const thumbprint = (create: boolean) =>
  Effect.gen(function* () {
    const store = yield* DesktopDpopKeyStore.DesktopDpopKeyStore;
    return Option.map(yield* store.publicJwk(create), computeDpopJwkThumbprint);
  });

const withBaseDir = <A, E, R>(use: (baseDir: string) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    return yield* use(yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-dpop-key-test-" }));
  }).pipe(Effect.provide(NodeServices.layer));

describe("DesktopDpopKeyStore", () => {
  it.effect("creates a key only when asked and keeps it across launches", () =>
    withBaseDir((baseDir) =>
      Effect.gen(function* () {
        assert.isTrue(
          Option.isNone(yield* thumbprint(false).pipe(Effect.provide(launch(baseDir)))),
        );
        const created = yield* thumbprint(true).pipe(Effect.provide(launch(baseDir)));
        assert.isTrue(Option.isSome(created));

        yield* Effect.gen(function* () {
          assert.deepStrictEqual(yield* thumbprint(false), created);
          const store = yield* DesktopDpopKeyStore.DesktopDpopKeyStore;
          const input = new TextEncoder().encode("header.payload");
          const jwk = Option.getOrThrow(yield* store.publicJwk(false));
          const signature = yield* store.sign(input);
          const verified = yield* Effect.promise(async () => {
            const algorithm = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
            const key = await crypto.subtle.importKey("jwk", jwk, algorithm, false, ["verify"]);
            return crypto.subtle.verify(algorithm, key, new Uint8Array(signature), input);
          });
          assert.isTrue(verified);
        }).pipe(Effect.provide(launch(baseDir)));
      }),
    ),
  );

  it.effect("does not replace a saved key while the OS keyring is unavailable", () =>
    withBaseDir((baseDir) =>
      Effect.gen(function* () {
        const created = yield* thumbprint(true).pipe(Effect.provide(launch(baseDir)));
        const locked = yield* thumbprint(true).pipe(
          Effect.provide(launch(baseDir, { available: false })),
          Effect.flip,
        );
        assert.strictEqual(locked._tag, "DesktopDpopKeyStoreError");
        assert.deepStrictEqual(
          yield* thumbprint(false).pipe(Effect.provide(launch(baseDir))),
          created,
        );
      }),
    ),
  );

  it.effect("finds each key again when the OS switches encryption keys and back", () =>
    withBaseDir((baseDir) =>
      Effect.gen(function* () {
        const load = (osKey: string) =>
          thumbprint(true).pipe(Effect.provide(launch(baseDir, { osKey })));
        const first = yield* load("a");
        const second = yield* load("b");
        assert.notDeepEqual(second, first);
        const third = yield* load("c");
        assert.deepStrictEqual(yield* load("a"), first);
        assert.deepStrictEqual(yield* load("b"), second);
        assert.deepStrictEqual(yield* load("c"), third);
      }),
    ),
  );

  it.effect("replaces a damaged key file and skips damaged older ones", () =>
    withBaseDir((baseDir) =>
      Effect.gen(function* () {
        const damage = (name: string, contents: string) =>
          Effect.gen(function* () {
            const fileSystem = yield* FileSystem.FileSystem;
            const { stateDir } = yield* DesktopEnvironment.DesktopEnvironment;
            yield* fileSystem.writeFileString(`${stateDir}/${name}`, contents);
          }).pipe(Effect.provide(launch(baseDir)));
        const load = (osKey: string) =>
          thumbprint(true).pipe(Effect.provide(launch(baseDir, { osKey })));
        const first = yield* load("a");
        yield* load("b");
        yield* damage("dpop-key.encrypted.0.undecryptable", "not base64!");
        assert.deepStrictEqual(yield* load("a"), first);

        // Decrypts, but to something that is not a key.
        yield* damage("dpop-key.encrypted", btoa("encrypted:c:garbage"));
        const replaced = yield* load("c");
        assert.isTrue(Option.isSome(replaced));
        assert.deepStrictEqual(yield* load("c"), replaced);
      }),
    ),
  );

  it.effect("keeps the saved key when its replacement cannot be written", () =>
    withBaseDir((baseDir) =>
      Effect.gen(function* () {
        const first = yield* thumbprint(true).pipe(Effect.provide(launch(baseDir)));
        yield* Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const { stateDir } = yield* DesktopEnvironment.DesktopEnvironment;
          yield* Effect.acquireUseRelease(
            fileSystem.chmod(stateDir, 0o500),
            () => thumbprint(true).pipe(Effect.flip),
            () => fileSystem.chmod(stateDir, 0o700),
          );
        }).pipe(Effect.provide(launch(baseDir, { osKey: "b" })));
        assert.deepStrictEqual(
          yield* thumbprint(false).pipe(Effect.provide(launch(baseDir))),
          first,
        );
      }),
    ),
  );
});
