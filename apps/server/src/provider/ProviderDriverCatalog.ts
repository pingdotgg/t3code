import type { AnyProviderDriver } from "@t3tools/provider-core/server/driver";
import type { ServerProviderPlugin } from "@t3tools/contracts";
import { ProviderPluginSelection } from "@t3tools/plugin-api/release";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import type { PreparedProviderInputs } from "../plugins/providerPreparation.ts";
import { loadProviderPlugins } from "../plugins/providerPlugins.ts";
import { ProviderPluginError } from "../plugins/ProviderPluginError.ts";
import { reserveProviderOwnership } from "../plugins/providerOwnership.ts";
import { restoreProviderSecretFields } from "../settingsSecrets.ts";

import {
  BUILT_IN_DRIVERS,
  BUILT_IN_USAGE_DRIVERS,
  type BuiltInDriversEnv,
  type BuiltInUsageReadersEnv,
} from "./builtInDrivers.ts";

const decodeSelection = Schema.decodeEffect(Schema.fromJsonString(ProviderPluginSelection));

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
    const environment = yield* HostProcess.Environment;
    const configured = environment.T3CODE_PROVIDER_PLUGINS?.trim();
    if (configured) {
      const selection = yield* decodeSelection(configured).pipe(
        Effect.mapError((cause) => new ProviderPluginError({ stage: "selection", cause })),
      );
      const owners = yield* reserveProviderOwnership(selection);
      restoreProviderSecretFields(owners);
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const presetSource = { stateDir, fs: yield* FileSystem.FileSystem, path: yield* Path.Path };
      return Layer.effect(
        ProviderDriverCatalog,
        loadProviderPlugins(selection, undefined, owners, presetSource).pipe(
          // What a loaded artifact declared about its secrets must survive a later cold start.
          Effect.tap((catalog) => reserveProviderOwnership(selection, catalog.owners)),
        ),
      );
    }
    // A newer host must not adopt an account ID reserved by an absent plugin.
    const owners = yield* reserveProviderOwnership({ format: 1, plugins: [] });
    restoreProviderSecretFields(owners);
    return Layer.succeed(ProviderDriverCatalog, ProviderDriverCatalog.defaultValue());
  }),
);
