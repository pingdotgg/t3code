// oxlint-disable-next-line effecttsgo/node-builtin-import -- reads real Windows ACLs through icacls.exe and whoami.exe.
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
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";

import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import { RestrictFileToCurrentUser, WindowsAclError } from "./windowsOwnerOnlyAcl.ts";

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

  it.effect.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
    "leaves only the current user able to open saved secrets on Windows",
    () =>
      Effect.gen(function* () {
        const { secretsDir } = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const { join } = yield* Path.Path;
        const run = (exe: string, args: ReadonlyArray<string>) =>
          NodeChildProcess.execFileSync(windowsSystem32Path(process.env, exe), args, {
            encoding: "utf8",
          });
        const userSid = /"(S-[\d-]+)"/.exec(run("whoami.exe", ["/user", "/fo", "csv", "/nh"]))?.[1];
        // A secret from an earlier run that every local account can read.
        yield* fileSystem.makeDirectory(join(secretsDir, "files"), { recursive: true });
        yield* fileSystem.writeFileString(join(secretsDir, "earlier.bin"), "earlier");
        run("icacls.exe", [join(secretsDir, "earlier.bin"), "/grant", "*S-1-5-32-545:(R)"]);

        const secretStore = yield* ServerSecretStore.make;
        yield* secretStore.set("later", new TextEncoder().encode("later"));
        yield* secretStore.create("created", new TextEncoder().encode("created"));
        yield* fileSystem.writeFileString(join(secretsDir, "files", "delivered"), "x");

        // `/save` prints each path's ACL as SDDL, which reads the same in every Windows language.
        const saved = join(yield* fileSystem.makeTempDirectoryScoped(), "acl.txt");
        run("icacls.exe", [join(secretsDir, "*"), "/save", saved, "/T"]);
        const lines = new TextDecoder("utf-16le")
          .decode(yield* fileSystem.readFile(saved))
          .split(/\r?\n/);
        const dacls = new Map<string, string>();
        for (let index = 0; index + 1 < lines.length; index += 2) {
          dacls.set(lines[index]!, lines[index + 1]!);
        }

        // SDDL names the built-in Administrator (RID 500, as on CI runners) by its alias.
        const ownerOnly = `D:PAI(A;;FA;;;${userSid?.endsWith("-500") ? "LA" : userSid})`;
        assert.equal(dacls.get("earlier.bin"), ownerOnly);
        assert.equal(dacls.get("later.bin"), ownerOnly);
        assert.equal(dacls.get("created.bin"), ownerOnly);
        // Delivered files are for the agent's sandboxed command, so they keep the directory's grants.
        assert.notEqual(dacls.get("files\\delivered") ?? ownerOnly, ownerOnly);
        assert.equal(yield* fileSystem.readFileString(join(secretsDir, "earlier.bin")), "earlier");
      }).pipe(Effect.scoped, Effect.provide(layerServerConfig())),
  );

  it.effect("fails closed on Windows unless the volume has no ACLs", () =>
    Effect.gen(function* () {
      const { secretsDir } = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const { join } = yield* Path.Path;
      yield* fileSystem.makeDirectory(secretsDir, { recursive: true });
      yield* fileSystem.writeFileString(join(secretsDir, "earlier.bin"), "earlier");

      const failWith = (win32Error: number) => () => {
        throw new WindowsAclError({ call: "SetNamedSecurityInfoW", win32Error });
      };

      // ERROR_ACCESS_DENIED on an existing secret must stop the store before it reads that value.
      const error = yield* Effect.flip(
        ServerSecretStore.make.pipe(Effect.provideService(RestrictFileToCurrentUser, failWith(5))),
      );
      assert.equal(error._tag, "SecretStoreSecureError");

      // ERROR_NOT_SUPPORTED: no ACL could restrict the file, so the store works as it did before.
      const secretStore = yield* ServerSecretStore.make.pipe(
        Effect.provideService(RestrictFileToCurrentUser, failWith(50)),
      );
      yield* secretStore.set("later", new TextEncoder().encode("later"));
      assert.equal(yield* fileSystem.readFileString(join(secretsDir, "later.bin")), "later");
    }).pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provide(layerServerConfig()),
    ),
  );
});
