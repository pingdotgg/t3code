import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  PROJECT_RUNTIME_PRESETS,
  ProjectRuntimes,
  type ProjectRuntimePathMapEntry,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettingsModule from "../serverSettings.ts";

const dev = PROJECT_RUNTIME_PRESETS.find((preset) => preset.id === "dev")!.runtime;
const decodeRuntimes = Schema.decodeUnknownSync(ProjectRuntimes);
const withPathMap = (pathMap: ReadonlyArray<ProjectRuntimePathMapEntry>) => ({
  runtimes: decodeRuntimes({ dev: { ...dev, pathMap } }),
});

const layerServerSettings = () =>
  ServerSettingsModule.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
    Layer.provideMerge(
      Layer.fresh(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3code-runtime-settings-test-" }),
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

it.effect("refuses a path map whose host folder does not exist", () =>
  Effect.gen(function* () {
    const service = yield* ServerSettingsModule.ServerSettingsService;
    const missing = "/definitely/not/here";

    const error = yield* Effect.flip(
      service.updateSettings(withPathMap([{ hostPath: missing, runtimePath: "/work" }])),
    );

    assert.equal(error.operation, "write-runtime");
    assert.equal(error.runtimeId, "dev");
    assert.include(error.message, missing);
    assert.isUndefined((yield* service.getSettings).runtimes);
  }).pipe(Effect.provide(layerServerSettings())),
);

it.effect("saves a path map whose host folder exists", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const service = yield* ServerSettingsModule.ServerSettingsService;
    const folder = yield* fs.makeTempDirectoryScoped({ prefix: "t3-runtime-map-" });

    yield* service.updateSettings(withPathMap([{ hostPath: folder, runtimePath: "/work" }]));

    assert.deepEqual(Object.keys((yield* service.getSettings).runtimes ?? {}), ["dev"]);
  }).pipe(Effect.scoped, Effect.provide(layerServerSettings())),
);

it.effect("refuses path map entries with overlapping host folders", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const service = yield* ServerSettingsModule.ServerSettingsService;
    const folder = yield* fs.makeTempDirectoryScoped({ prefix: "t3-runtime-map-" });
    yield* fs.makeDirectory(`${folder}/inner`);

    const error = yield* Effect.flip(
      service.updateSettings(
        withPathMap([
          { hostPath: folder, runtimePath: "/a" },
          { hostPath: `${folder}/inner`, runtimePath: "/b" },
        ]),
      ),
    );

    assert.equal(error.operation, "write-runtime");
    assert.include(error.message, "overlap");
  }).pipe(Effect.scoped, Effect.provide(layerServerSettings())),
);

it.effect("refuses exec args that use a placeholder exec can't fill", () =>
  Effect.gen(function* () {
    const service = yield* ServerSettingsModule.ServerSettingsService;

    const error = yield* Effect.flip(
      service.updateSettings({
        runtimes: decodeRuntimes({
          dev: { ...dev, exec: { ...dev.exec, ttyArgs: [...dev.exec.args, "{threadId}"] } },
        }),
      }),
    );

    assert.equal(error.operation, "write-runtime");
    assert.equal(error.runtimeId, "dev");
    assert.include(error.message, "can't use {threadId}");
    assert.isUndefined((yield* service.getSettings).runtimes);
  }).pipe(Effect.provide(layerServerSettings())),
);

it.effect("keeps a valid runtime next to an invalid one without resetting the file", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    yield* fs.writeFileString(
      config.settingsPath,
      JSON.stringify({
        enableAgentBrowserAccess: true,
        runtimes: { dev, broken: { displayName: "x" } },
      }),
    );
    const service = yield* ServerSettingsModule.ServerSettingsService;

    const settings = yield* service.getSettings;

    assert.deepEqual(Object.keys(settings.runtimes ?? {}), ["dev"]);
    assert.equal(settings.enableAgentBrowserAccess, true);
  }).pipe(Effect.provide(layerServerSettings())),
);
