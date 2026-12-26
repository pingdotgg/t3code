// oxlint-disable-next-line effecttsgo/node-builtin-import -- icacls reports the access list Windows actually applied.
import * as NodeChildProcess from "node:child_process";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as PlatformError from "effect/PlatformError";

import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import { WindowsSecretAcl } from "./windowsSecretAcl.ts";

const layerServerConfig = () =>
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-secret-store-test-" });

const layerServerSecretStore = () => Layer.provide(ServerSecretStore.layer, layerServerConfig());

const layerConcurrentReadMissFileSystem = Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const readCountRef = yield* Ref.make(0);
    const readBarrier = yield* Deferred.make<void>();

    return {
      ...fileSystem,
      readFile: (path) =>
        /[\\/]session-signing-key\.bin$/.test(String(path))
          ? Ref.updateAndGet(readCountRef, (count) => count + 1).pipe(
              Effect.flatMap((count) => {
                if (count > 2) {
                  return fileSystem.readFile(path);
                }
                return Effect.gen(function* () {
                  if (count === 2) {
                    yield* Deferred.succeed(readBarrier, void 0);
                  }
                  yield* Deferred.await(readBarrier);
                  return yield* PlatformError.systemError({
                    _tag: "NotFound",
                    module: "FileSystem",
                    method: "readFile",
                    pathOrDescriptor: String(path),
                    description: "Secret file does not exist yet.",
                  });
                });
              }),
            )
          : fileSystem.readFile(path),
    } satisfies FileSystem.FileSystem;
  }),
).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const layerConcurrentCreateSecretStore = () =>
  ServerSecretStore.layer.pipe(
    Layer.provide(layerServerConfig()),
    Layer.provideMerge(layerConcurrentReadMissFileSystem),
  );

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("ServerSecretStore.layer", (it) => {
  it.effect("reuses an existing secret instead of regenerating it", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore.ServerSecretStore;

      const first = yield* secretStore.getOrCreateRandom("session-signing-key", 32);
      const second = yield* secretStore.getOrCreateRandom("session-signing-key", 32);

      assert.deepEqual(Array.from(second), Array.from(first));
    }).pipe(Effect.provide(layerServerSecretStore())),
  );

  it.effect("refuses a name that would leave the secrets directory", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore.ServerSecretStore;
      const value = new TextEncoder().encode("planted");
      for (const name of ["marker-x/../session-signing-key", "marker-x\\..\\session-signing-key"]) {
        for (const write of [secretStore.create, secretStore.set]) {
          assert.equal((yield* write(name, value).pipe(Effect.flip))._tag, "SecretStoreNameError");
        }
        assert.equal((yield* secretStore.get(name).pipe(Effect.flip))._tag, "SecretStoreNameError");
        assert.equal(
          (yield* secretStore.remove(name).pipe(Effect.flip))._tag,
          "SecretStoreNameError",
        );
      }
      assert.isTrue(Option.isNone(yield* secretStore.get("session-signing-key")));
    }).pipe(Effect.provide(layerServerSecretStore())),
  );

  it.effect("replaces an empty persisted secret with a fresh random one", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore.ServerSecretStore;
      yield* secretStore.set("session-signing-key", new Uint8Array());

      const secret = yield* secretStore.getOrCreateRandom("session-signing-key", 32);
      const persisted = yield* secretStore.get("session-signing-key");

      assert.equal(secret.byteLength, 32);
      assert.deepEqual(Array.from(Option.getOrThrow(persisted)), Array.from(secret));
    }).pipe(Effect.provide(layerServerSecretStore())),
  );

  it.effect("returns the persisted secret when concurrent creators race", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore.ServerSecretStore;

      const [first, second] = yield* Effect.all(
        [
          secretStore.getOrCreateRandom("session-signing-key", 32),
          secretStore.getOrCreateRandom("session-signing-key", 32),
        ],
        { concurrency: "unbounded" },
      );
      const persisted = yield* secretStore.get("session-signing-key");
      const persistedBytes = Option.getOrThrow(persisted);

      assert.deepEqual(Array.from(first), Array.from(persistedBytes));
      assert.deepEqual(Array.from(second), Array.from(persistedBytes));
    }).pipe(Effect.provide(layerConcurrentCreateSecretStore())),
  );

  it.effect("does not start on Windows when the secrets directory cannot be restricted", () =>
    Effect.gen(function* () {
      const build = (restrictToCurrentUser: () => boolean) =>
        Layer.build(layerServerSecretStore()).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(WindowsSecretAcl, {
            restrictToCurrentUser,
            allowReadersOf: () => undefined,
          }),
          Effect.scoped,
          Effect.exit,
        );

      // A native binding that will not load says nothing about the volume, so it is not a pass.
      const unloadable = yield* build(() => {
        throw new Error("Cannot find module 'koffi'");
      });
      assert.isTrue(unloadable._tag === "Failure");
      assert.include(String(unloadable), "SecretStoreSecureError");
      assert.isTrue((yield* build(() => false))._tag === "Success");
    }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
    "closes the store to other Windows accounts and keeps a delivery handed over across starts",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { secretsDir } = yield* ServerConfig.ServerConfig;
        const icacls = (...args: ReadonlyArray<string>) =>
          NodeChildProcess.execFileSync("icacls", args, { encoding: "utf8" });
        const grantees = (target: string) =>
          Array.from(
            new Set(
              icacls(target)
                .slice(target.length)
                .split(/\r?\n/)
                .flatMap((line) => /^\s*(.+?):\(/.exec(line)?.[1] ?? []),
            ),
          ).toSorted();

        // Stands in for a provider's sandbox account: DefaultAccount exists on every machine and
        // icacls only grants to an account it can resolve.
        const ownSid = /S-1-5-21-[\d-]+/.exec(
          NodeChildProcess.execFileSync("whoami", ["/user", "/fo", "csv", "/nh"], {
            encoding: "utf8",
          }),
        )?.[0];
        assert.isDefined(ownSid);
        const sandbox = `${ownSid?.replace(/-\d+$/, "")}-503`;
        // Read-only for the sandbox account, and nothing for a built-in group.
        const assertHandedOver = (target: string) => {
          assert.include(icacls(target, "/findsid", `*${sandbox}`), target, target);
          assert.lengthOf(icacls(target).match(/:\(R\)/g) ?? [], 1, target);
          assert.notInclude(grantees(target), "BUILTIN\\Users", target);
        };

        // What an earlier build left behind: a store and a delivery under grants inherited from
        // a state directory that a sandbox account and a built-in group may modify, one of them
        // with inheritance blocked.
        const stateDir = path.dirname(secretsDir);
        const saved = path.join(secretsDir, "session-signing-key.bin");
        const delivered = path.join(secretsDir, "files", "delivered");
        yield* fileSystem.makeDirectory(path.dirname(delivered), { recursive: true });
        yield* fileSystem.writeFileString(saved, "saved");
        yield* fileSystem.writeFileString(delivered, "delivered");
        icacls(stateDir, "/grant", "*S-1-5-32-545:(OI)(CI)M", `*${sandbox}:(OI)(CI)M`);
        icacls(saved, "/inheritance:d");
        assert.include(grantees(delivered), "BUILTIN\\Users");

        const created = path.join(secretsDir, "created-after.bin");
        const deliveredAfter = path.join(secretsDir, "files", "delivered-after");
        const assertClosed = () => {
          const allowed = grantees(secretsDir);
          assert.lengthOf(allowed, 2);
          assert.include(allowed, "NT AUTHORITY\\SYSTEM");
          for (const target of [saved, created, path.dirname(delivered)]) {
            assert.deepEqual(grantees(target), allowed, target);
          }
        };
        const start = <A, E>(effect: Effect.Effect<A, E, ServerSecretStore.ServerSecretStore>) =>
          effect.pipe(Effect.provide(ServerSecretStore.layer));

        yield* start(
          Effect.gen(function* () {
            const secretStore = yield* ServerSecretStore.ServerSecretStore;
            yield* secretStore.set("created-after", new TextEncoder().encode("new"));
            assertClosed();
            assert.equal(yield* fileSystem.readFileString(saved), "saved");
            assertHandedOver(delivered);

            yield* fileSystem.writeFileString(deliveredAfter, "new");
            assert.notInclude(icacls(deliveredAfter, "/findsid", `*${sandbox}`), deliveredAfter);
            (yield* WindowsSecretAcl).allowReadersOf(deliveredAfter, stateDir);
            assertHandedOver(deliveredAfter);
          }),
        );

        // A restart, or a CLI command against the same home, leaves a command that already
        // holds a delivery's path able to read it.
        yield* start(Effect.void.pipe(Effect.andThen(ServerSecretStore.ServerSecretStore)));
        assertClosed();
        assertHandedOver(deliveredAfter);
        assert.equal(yield* fileSystem.readFileString(deliveredAfter), "new");
      }).pipe(Effect.provide(layerServerConfig())),
  );
});
