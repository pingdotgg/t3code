import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { migrateForkEnvironmentName } from "./forkEnvironmentName.ts";

const migratedName = (environmentName: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const configLayer = ServerConfig.layerTest(process.cwd(), yield* fs.makeTempDirectoryScoped());
    return yield* Effect.gen(function* () {
      const { settingsPath } = yield* ServerConfig.ServerConfig;
      yield* fs.writeFileString(settingsPath, JSON.stringify({ forkEnvironmentName: " Mini " }));
      yield* migrateForkEnvironmentName;
      return (yield* (yield* ServerSettings.ServerSettingsService).getSettings).environmentName;
    }).pipe(
      Effect.provide(Layer.merge(configLayer, ServerSettings.layerTest({ environmentName }))),
    );
  });

it.layer(NodeServices.layer)("fork environment name migration", (it) => {
  it.effect("copies the fork's name into an unset environmentName", () =>
    Effect.gen(function* () {
      expect(yield* migratedName("")).toBe("Mini");
    }),
  );

  it.effect("keeps a name already set", () =>
    Effect.gen(function* () {
      expect(yield* migratedName("Studio")).toBe("Studio");
    }),
  );
});
