import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Redacted from "effect/Redacted";
import * as WriterRegistry from "./WriterRegistry.ts";
import { WriterSecrets } from "./deploymentConfig.ts";

const readKeys = Config.Redacted("DEVELOPER_KEYS").pipe(Effect.provide(WriterSecrets));

it.effect("loads the private writer registry as deployment configuration", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    yield* fs.makeDirectory(`${home}/.config/t3-task-cache`, { recursive: true });
    yield* fs.writeFileString(`${home}/.config/t3-task-cache/writers.json`, '{"maria":"digest"}');
    yield* fs.writeFileString(
      `${home}/.config/t3-task-cache/readers.json`,
      '{"ci-reader":"digest"}',
    );
    const keys = yield* readKeys.pipe(
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ HOME: home }))),
    );
    expect(JSON.parse(Redacted.value(keys))).toEqual({ maria: "digest" });
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("fails instead of deploying an empty registry when credentials are missing", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    const result = yield* readKeys.pipe(
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ HOME: home }))),
      Effect.exit,
    );
    expect(Exit.isFailure(result)).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("keeps the committed registry intact if a replacement write fails", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    const state = `${home}/.config/t3-task-cache`;
    yield* fs.makeDirectory(state, { recursive: true });
    const original = '{"maria":"digest"}';
    yield* fs.writeFileString(`${state}/writers.json`, original);
    const result = yield* WriterRegistry.WriterRegistry.pipe(
      Effect.flatMap((registry) => registry.update("theo", false, "https://cache.example")),
      Effect.provide(
        WriterRegistry.layer.pipe(
          Layer.provide([
            ConfigProvider.layer(ConfigProvider.fromUnknown({ HOME: home })),
            Layer.succeed(FileSystem.FileSystem, {
              ...fs,
              writeFileString: (path) =>
                fs
                  .writeFileString(path, "partial")
                  .pipe(Effect.andThen(Effect.die("disk write failed"))),
            }),
          ]),
        ),
      ),
      Effect.exit,
    );
    expect(Exit.isFailure(result)).toBe(true);
    expect(yield* fs.readFileString(`${state}/writers.json`)).toBe(original);
    expect(yield* fs.exists(`${state}/writers.lock`)).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
