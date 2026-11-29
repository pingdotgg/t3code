import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";

import * as Sqlite from "./persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "./provider/ProviderInstanceRegistry.ts";

import * as ServerConfig from "./config.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as RetiredInference from "./retiredInference.ts";

type RemoveOptions = Parameters<FileSystem.FileSystem["remove"]>[1];

const layerRemovalDeniedFor = (isDenied: (path: string, options: RemoveOptions) => boolean) =>
  Layer.effect(
    FileSystem.FileSystem,
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      return {
        ...fileSystem,
        remove: (path, options) =>
          isDenied(String(path), options)
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "remove",
                  pathOrDescriptor: path,
                  description: "Permission denied while removing a file.",
                }),
              )
            : fileSystem.remove(path, options),
      } satisfies FileSystem.FileSystem;
    }),
  );

const layerDirectoryRemovalDeniedFileSystem = layerRemovalDeniedFor(
  (_path, options) => options?.recursive === true,
);
const layerSecretRemovalDeniedFileSystem = layerRemovalDeniedFor((path) => path.endsWith(".bin"));

const layerRetirement = () =>
  ServerSecretStore.layer.pipe(
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-retired-inference-test-" }),
    ),
  );

const retiredInferenceSecretNames = [
  "inference-proxy-state",
  "inference-proxy-local",
  "traex-consumer-route",
];

const emptyRegistry = Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
  getInstance: () => Effect.die("No routed homes to resolve"),
  listInstances: Effect.succeed([]),
  listUnavailable: Effect.succeed([]),
  streamChanges: Stream.empty,
  subscribeChanges: Effect.die("No routed homes to watch"),
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, Sqlite.layerMemory, emptyRegistry))(
  "retired inference leftovers",
  (it) => {
    it.effect("removes the proxy directory and its stored secrets", () =>
      Effect.gen(function* () {
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        const retiredInferenceDir = path.join(stateDir, "inference-proxy");
        const kept = "session-signing-key";
        yield* fs.makeDirectory(path.join(retiredInferenceDir, "bin"), { recursive: true });
        yield* fs.writeFileString(path.join(retiredInferenceDir, "bin", "proxy"), "binary");
        for (const name of [...retiredInferenceSecretNames, kept]) {
          yield* secrets.set(name, new TextEncoder().encode("stored-value"));
        }

        yield* RetiredInference.retire;

        assert.isFalse(yield* fs.exists(retiredInferenceDir));
        for (const name of retiredInferenceSecretNames) {
          assert.isTrue(Option.isNone(yield* secrets.get(name)));
        }
        assert.isTrue(Option.isSome(yield* secrets.get(kept)));
      }).pipe(Effect.provide(layerRetirement())),
    );

    it.effect("starts cleanly when nothing was left behind", () =>
      Effect.gen(function* () {
        const secrets = yield* ServerSecretStore.ServerSecretStore;

        const exit = yield* Effect.exit(RetiredInference.retire);

        assert.isTrue(Exit.isSuccess(exit));
        for (const name of retiredInferenceSecretNames) {
          assert.isTrue(Option.isNone(yield* secrets.get(name)));
        }
      }).pipe(Effect.provide(layerRetirement())),
    );

    it.effect("still removes the secrets when the directory cannot be removed", () =>
      Effect.gen(function* () {
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        const retiredInferenceDir = path.join(stateDir, "inference-proxy");
        yield* fs.makeDirectory(retiredInferenceDir, { recursive: true });
        yield* secrets.set("inference-proxy-state", new TextEncoder().encode("stored-value"));

        const exit = yield* Effect.exit(RetiredInference.retire);

        assert.isTrue(Exit.isSuccess(exit));
        assert.isTrue(yield* fs.exists(retiredInferenceDir));
        assert.isTrue(Option.isNone(yield* secrets.get("inference-proxy-state")));
      }).pipe(
        Effect.provide(
          ServerSecretStore.layer.pipe(
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-retired-inference-test-" }),
            ),
            Layer.provideMerge(layerDirectoryRemovalDeniedFileSystem),
          ),
        ),
      ),
    );

    it.effect("keeps starting when a secret cannot be removed", () =>
      Effect.gen(function* () {
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        yield* secrets.set("inference-proxy-state", new TextEncoder().encode("stored-value"));

        const exit = yield* Effect.exit(RetiredInference.retire);

        assert.isTrue(Exit.isSuccess(exit));
      }).pipe(
        Effect.provide(
          ServerSecretStore.layer.pipe(
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-retired-inference-test-" }),
            ),
            Layer.provideMerge(layerSecretRemovalDeniedFileSystem),
          ),
        ),
      ),
    );
  },
);
