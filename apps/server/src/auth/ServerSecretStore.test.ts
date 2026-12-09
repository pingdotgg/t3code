import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as PlatformError from "effect/PlatformError";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";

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
});

type RecordedStep = "open" | "writeAll" | "sync" | "chmod" | "rename";

interface Recorder {
  readonly events: Array<string>;
  failAt: RecordedStep | undefined;
  // When set, the step records its event, signals `hung`, and then never completes, so a test
  // can interrupt `set` while it is stuck there.
  hangAt?: RecordedStep | undefined;
  hung?: Deferred.Deferred<void> | undefined;
}

const layerRecordingFileSystem = (recorder: Recorder) =>
  Layer.effect(
    FileSystem.FileSystem,
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const target = (path: string) => (path.endsWith(".tmp") ? "temp" : "secret");
      const record = <A, R>(
        step: RecordedStep,
        detail: string,
        effect: Effect.Effect<A, PlatformError.PlatformError, R>,
      ) =>
        Effect.suspend(() => {
          recorder.events.push(detail);
          if (recorder.hangAt === step) {
            return (
              recorder.hung === undefined ? Effect.void : Deferred.succeed(recorder.hung, void 0)
            ).pipe(Effect.andThen(Effect.never));
          }
          return recorder.failAt === step
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: step,
                  description: "Injected failure.",
                }),
              )
            : effect;
        });

      return {
        ...fileSystem,
        open: (path, options) =>
          record(
            "open",
            `open(${target(path)}, ${options?.flag}, ${options?.mode?.toString(8)})`,
            fileSystem.open(path, options),
          ).pipe(
            // `Object.create` keeps every other `File` member reachable through the prototype.
            Effect.map(
              (file) =>
                Object.create(file, {
                  writeAll: {
                    value: (buffer: Uint8Array) =>
                      record("writeAll", "writeAll", file.writeAll(buffer)),
                  },
                  sync: { value: record("sync", "sync", file.sync) },
                }) as FileSystem.File,
            ),
          ),
        chmod: (path, mode) =>
          record(
            "chmod",
            `chmod(${target(path)}, ${mode.toString(8)})`,
            fileSystem.chmod(path, mode),
          ),
        rename: (oldPath, newPath) =>
          record(
            "rename",
            `rename(${target(oldPath)} -> ${target(newPath)})`,
            fileSystem.rename(oldPath, newPath),
          ),
      } satisfies FileSystem.FileSystem;
    }),
  ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const layerRecordingSecretStore = (recorder: Recorder) =>
  ServerSecretStore.layer.pipe(
    Layer.provideMerge(layerServerConfig()),
    Layer.provideMerge(layerRecordingFileSystem(recorder)),
  );

const secretsDirEntries = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const serverConfig = yield* ServerConfig.ServerConfig;
  return (yield* fileSystem.readDirectory(serverConfig.secretsDir)).toSorted();
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("ServerSecretStore.set", (it) => {
  it.effect("writes a synced owner-only temp file before the final rename", () => {
    const recorder: Recorder = { events: [], failAt: undefined };
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const platform = yield* HostProcess.Platform;
      const serverConfig = yield* ServerConfig.ServerConfig;
      const secretStore = yield* ServerSecretStore.ServerSecretStore;
      const previous = new TextEncoder().encode("previous");
      const next = new TextEncoder().encode("next-secret");
      yield* secretStore.set("session-signing-key", previous);
      recorder.events.length = 0;

      yield* secretStore.set("session-signing-key", next);

      assert.deepEqual(recorder.events, [
        "open(temp, wx, 600)",
        "writeAll",
        "sync",
        "chmod(temp, 600)",
        "rename(temp -> secret)",
      ]);
      assert.deepEqual(
        Array.from(Option.getOrThrow(yield* secretStore.get("session-signing-key"))),
        Array.from(next),
      );
      assert.deepEqual(yield* secretsDirEntries, ["session-signing-key.bin"]);
      // POSIX permission bits are not meaningful on Windows.
      if (platform !== "win32") {
        const info = yield* fileSystem.stat(
          path.join(serverConfig.secretsDir, "session-signing-key.bin"),
        );
        assert.equal(info.mode & 0o777, 0o600);
      }
    }).pipe(Effect.provide(layerRecordingSecretStore(recorder)));
  });

  it.effect.each([
    { failAt: "open", expectedEvents: ["open(temp, wx, 600)"] },
    { failAt: "writeAll", expectedEvents: ["open(temp, wx, 600)", "writeAll"] },
    { failAt: "sync", expectedEvents: ["open(temp, wx, 600)", "writeAll", "sync"] },
    {
      failAt: "chmod",
      expectedEvents: ["open(temp, wx, 600)", "writeAll", "sync", "chmod(temp, 600)"],
    },
    {
      failAt: "rename",
      expectedEvents: [
        "open(temp, wx, 600)",
        "writeAll",
        "sync",
        "chmod(temp, 600)",
        "rename(temp -> secret)",
      ],
    },
  ] satisfies ReadonlyArray<{ failAt: RecordedStep; expectedEvents: ReadonlyArray<string> }>)(
    "keeps the previous secret and removes the temp file when $failAt fails",
    ({ failAt, expectedEvents }) => {
      const recorder: Recorder = { events: [], failAt: undefined };
      return Effect.gen(function* () {
        const secretStore = yield* ServerSecretStore.ServerSecretStore;
        const previous = new TextEncoder().encode("previous");
        yield* secretStore.set("session-signing-key", previous);
        recorder.events.length = 0;
        recorder.failAt = failAt;

        const error = yield* secretStore
          .set("session-signing-key", new TextEncoder().encode("next-secret"))
          .pipe(Effect.flip);

        assert.equal(error._tag, "SecretStorePersistError");
        assert.deepEqual(recorder.events, [...expectedEvents]);
        assert.deepEqual(
          Array.from(Option.getOrThrow(yield* secretStore.get("session-signing-key"))),
          Array.from(previous),
        );
        assert.deepEqual(yield* secretsDirEntries, ["session-signing-key.bin"]);
      }).pipe(Effect.provide(layerRecordingSecretStore(recorder)));
    },
  );

  it.effect.each([
    { hangAt: "writeAll", expectedEvents: ["open(temp, wx, 600)", "writeAll"] },
    { hangAt: "sync", expectedEvents: ["open(temp, wx, 600)", "writeAll", "sync"] },
  ] satisfies ReadonlyArray<{ hangAt: RecordedStep; expectedEvents: ReadonlyArray<string> }>)(
    "keeps the previous secret and removes the temp file when $hangAt is interrupted",
    ({ hangAt, expectedEvents }) => {
      const recorder: Recorder = { events: [], failAt: undefined };
      return Effect.gen(function* () {
        const secretStore = yield* ServerSecretStore.ServerSecretStore;
        const previous = new TextEncoder().encode("previous");
        yield* secretStore.set("session-signing-key", previous);
        recorder.events.length = 0;
        recorder.hung = yield* Deferred.make<void>();
        recorder.hangAt = hangAt;

        const fiber = yield* secretStore
          .set("session-signing-key", new TextEncoder().encode("next-secret"))
          .pipe(Effect.forkChild);
        yield* Deferred.await(recorder.hung);
        // The temp file exists while the write is stuck, so the cleanup below is meaningful.
        assert.equal((yield* secretsDirEntries).length, 2);

        yield* Fiber.interrupt(fiber);

        assert.deepEqual(recorder.events, [...expectedEvents]);
        assert.deepEqual(
          Array.from(Option.getOrThrow(yield* secretStore.get("session-signing-key"))),
          Array.from(previous),
        );
        assert.deepEqual(yield* secretsDirEntries, ["session-signing-key.bin"]);
      }).pipe(Effect.provide(layerRecordingSecretStore(recorder)));
    },
  );
});
