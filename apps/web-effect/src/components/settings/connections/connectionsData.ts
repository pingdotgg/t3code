import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as EnvironmentServices from "../../../services/EnvironmentServices.ts";
import * as ServerConfig from "../../../services/ServerConfig.ts";
import * as SettingsCoreApi from "../../../services/SettingsCoreApi.ts";

export const SessionGrantsResult = Schema.Struct({
  authenticated: Schema.Boolean,
  scopes: Schema.Array(Schema.String),
  failed: Schema.Boolean,
});
export type SessionGrantsResult = typeof SessionGrantsResult.Type;

/** One saved machine's kind and version from its own server config; empty while unreachable. */
export const savedMachine = (environmentId: EnvironmentId) =>
  Stream.unwrap(
    Effect.map(Effect.service(ServerConfig.ServerConfig), (service) =>
      service.config.pipe(
        Stream.map((config) => ({
          environmentId,
          machine: resolveEnvironmentMachineKind(config),
          detected: config.environment.platform.machine ?? null,
          version: config.environment.serverVersion,
          renamable: config.environment.capabilities.environmentName === true,
        })),
        Stream.catch(() => Stream.empty),
      ),
    ),
  ).pipe(EnvironmentServices.streamInEnvironment(environmentId));

export const loadBalancingSettings = Stream.unwrap(
  Effect.map(Effect.service(SettingsCoreApi.SettingsCoreApi), (api) =>
    api.clientSettings.pipe(
      Stream.map((settings) => ({
        enabled: settings.loadBalancingEnabled,
        weights: settings.loadBalancingWeights,
      })),
    ),
  ),
);
