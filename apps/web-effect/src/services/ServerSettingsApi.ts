import { type ClientServerSettingsPatch, type ServerSettings } from "@t3tools/contracts/settings";
import { type ServerConfig as ServerConfigValue } from "@t3tools/contracts/server";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { msg } from "gt-i18n";
import { asText } from "../i18n/messages.ts";

import { errorMessage, type CoreServerState } from "../domain/settings/CoreSettingsDomain.ts";
import * as ServerConfig from "./ServerConfig.ts";
import * as T3Rpc from "./T3Rpc.ts";
import { sparseSettingsReply } from "./serverSettingsWire.ts";

// One environment's server settings. The app root provides the primary's and
// EnvironmentServices one per other environment, so a settings page scoped to a machine reads
// and writes that machine's settings, as apps/web's scoped settings write to the chosen server.

export class ServerSettingsStateError extends Schema.TaggedError<ServerSettingsStateError>()(
  "ServerSettingsStateError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "The settings server state stream failed.";
  }
}

export class ServerSettingsUpdateError extends Schema.TaggedError<ServerSettingsUpdateError>()(
  "ServerSettingsUpdateError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not save the server settings.";
  }
}

export class ServerSettingsApi extends Context.Service<
  ServerSettingsApi,
  {
    /** The environment's settings, keybindings and capabilities, live. */
    readonly serverState: Stream.Stream<CoreServerState, ServerSettingsStateError>;
    readonly updateServerSettings: (
      patch: typeof ClientServerSettingsPatch.Type,
    ) => Effect.Effect<ServerSettings, ServerSettingsUpdateError>;
  }
>()("@t3tools/web-effect/services/ServerSettingsApi") {}

/** What settings pages read from an environment's config. */
export function coreServerStateFromConfig(config: ServerConfigValue): CoreServerState {
  const capabilities = config.environment.capabilities;
  return {
    environmentId: config.environment.environmentId,
    environmentLabel: config.environment.label,
    serverVersion: config.environment.serverVersion,
    platformOs: config.environment.platform.os,
    settings: config.settings,
    keybindings: config.keybindings,
    keybindingsConfigPath: config.keybindingsConfigPath,
    keybindingIssues: config.issues.map((issue) => issue.message),
    availableEditors: [...config.availableEditors],
    agentFeedback: capabilities.agentFeedback === true,
    fastWorktreeCheckout: capabilities.fastWorktreeCheckout === true,
    deleteOldToolCalls: capabilities.deleteOldToolCalls === true,
    voiceTranscription: capabilities.voiceTranscription === true,
    cloudVoiceTranscription: capabilities.cloudVoiceTranscription === true,
    secretProviders: config.featureFlags?.secretProviders === true,
    textGenerators: config.managedPolicy?.limits?.providers?.allowedDrivers === undefined,
    managedOrganization: config.managedPolicy?.organization ?? null,
    managedSupportUrl: config.managedPolicy?.supportUrl ?? null,
    managedTelemetryOff: config.managedPolicy?.limits?.telemetry === false,
  };
}

const make = Effect.gen(function* () {
  const rpc = yield* T3Rpc.T3Rpc;
  const serverConfig = yield* ServerConfig.ServerConfig;
  return ServerSettingsApi.of({
    serverState: serverConfig.config.pipe(
      ServerConfig.selectConfig(
        ["environment", "settings", "keybindings", "issues"],
        coreServerStateFromConfig,
      ),
      Stream.mapError((cause) => new ServerSettingsStateError({ cause })),
    ),
    updateServerSettings: Effect.fn("ServerSettingsApi.updateServerSettings")(function* (patch) {
      return yield* rpc.client.pipe(
        Effect.flatMap((client) =>
          client[WS_METHODS.serverUpdateSettings]({ patch, ...sparseSettingsReply }),
        ),
        Effect.mapError((cause) => new ServerSettingsUpdateError({ cause })),
      );
    }),
  });
});

export const layer = Layer.effect(ServerSettingsApi, make);

/** What a settings page shows for a failure, in SettingsCoreApi's words. */
export function serverSettingsErrorText(
  error: ServerSettingsStateError | ServerSettingsUpdateError,
): string {
  switch (error._tag) {
    case "ServerSettingsStateError":
      return asText(msg`Settings stream error: ${{ error: errorMessage(error.cause) }}`);
    case "ServerSettingsUpdateError":
      return errorMessage(error.cause);
  }
}
