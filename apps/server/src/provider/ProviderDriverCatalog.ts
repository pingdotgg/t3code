import type { AnyProviderDriver } from "@t3tools/provider-core/server/driver";
import type { ServerProviderPlugin } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import { serveInstalledNode } from "../plugins/installedNodeArtifacts.ts";
import * as ProviderPluginSource from "../plugins/ProviderPluginSource.ts";
import type { PreparedProviderInputs } from "../plugins/providerPreparation.ts";
import { loadProviderPlugins } from "../plugins/providerPlugins.ts";
import { reserveProviderOwnership } from "../plugins/providerOwnership.ts";
import { restoreProviderSecretFields } from "../settingsSecrets.ts";

import {
  BUILT_IN_DRIVERS,
  BUILT_IN_USAGE_DRIVERS,
  type BuiltInDriversEnv,
  type BuiltInUsageReadersEnv,
} from "./builtInDrivers.ts";

export class ProviderDriverCatalog extends Context.Reference<{
  readonly drivers: ReadonlyArray<AnyProviderDriver<BuiltInDriversEnv>>;
  readonly usageDrivers: ReadonlyArray<
    AnyProviderDriver<BuiltInDriversEnv, BuiltInUsageReadersEnv>
  >;
  readonly preparedInputs?: PreparedProviderInputs;
  readonly providerPlugins?: ReadonlyArray<ServerProviderPlugin>;
}>("t3/provider/ProviderDriverCatalog", {
  defaultValue: () => ({ drivers: BUILT_IN_DRIVERS, usageDrivers: BUILT_IN_USAGE_DRIVERS }),
}) {}

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const { selection, installation } = yield* ProviderPluginSource.current;
    if (selection) {
      const owners = yield* reserveProviderOwnership(selection);
      restoreProviderSecretFields(owners);
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const presetSource = { stateDir, fs: yield* FileSystem.FileSystem, path: yield* Path.Path };
      return Layer.effect(
        ProviderDriverCatalog,
        Effect.gen(function* () {
          const runtimeSelection = installation?.nodeFiles.size
            ? yield* serveInstalledNode(installation)
            : selection;
          const catalog = yield* loadProviderPlugins(
            runtimeSelection,
            undefined,
            owners,
            presetSource,
          );
          // What a loaded artifact declared about its secrets must survive a later cold start.
          yield* reserveProviderOwnership(selection, catalog.owners);
          return catalog;
        }),
      );
    }
    // A newer host must not adopt an account ID reserved by an absent plugin.
    const owners = yield* reserveProviderOwnership({ format: 1, plugins: [] });
    restoreProviderSecretFields(owners);
    return Layer.succeed(ProviderDriverCatalog, ProviderDriverCatalog.defaultValue());
  }),
);
