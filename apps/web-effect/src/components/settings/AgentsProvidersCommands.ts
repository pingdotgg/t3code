import { Command, Query } from "effect/ui";
import {
  ClientServerSettingsPatch,
  EnvironmentId,
  ProviderInstanceId,
  ProjectId,
  TextGeneratorConfig,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as EffectRecord from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import { AuthOutcome, authOutcome, Outcome, outcome } from "./AgentsCommands.ts";
import { AgentsEnvironmentTag } from "../../domain/settings/AgentsModel.ts";
import {
  AgentsAcpAgent,
  AgentsAcpSessions,
  AgentsInstallState,
  AgentsProviderSettings,
  AgentsTextGeneratorModel,
} from "../../domain/settings/AgentsProvidersModel.ts";

export const AgentsAcpSessionsTag = Query.Tag("settings-agents/acp-sessions");

export class GetAgentsProviderSettings extends Query.Service<GetAgentsProviderSettings>()(
  "settings-agents/GetAgentsProviderSettings",
  {
    args: { environmentId: Schema.NullOr(EnvironmentId) },
    success: AgentsProviderSettings,
    error: Schema.String,
    staleTime: "30 seconds",
    tags: [AgentsEnvironmentTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return () =>
        api.providerSettings.pipe(Effect.mapError(SettingsAgentsApi.settingsAgentsErrorText));
    }),
  );
}

export class SaveServerSettings extends Command.Service<SaveServerSettings>()(
  "settings-agents/SaveServerSettings",
  {
    args: { patch: ClientServerSettingsPatch },
    success: Outcome,
    mode: "queue",
    invalidates: () => [AgentsEnvironmentTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ patch }) => outcome(api.saveServerSettings(patch));
    }),
  );
}

export const ProviderAuthStep = Schema.Literals([
  "start",
  "credentials",
  "complete",
  "removeMethod",
]);

export class RunProviderAuthStep extends Command.Service<RunProviderAuthStep>()(
  "settings-agents/RunProviderAuthStep",
  {
    args: {
      step: ProviderAuthStep,
      instanceId: ProviderInstanceId,
      flowId: Schema.NullOr(Schema.String),
      interactionId: Schema.NullOr(Schema.String),
      methodId: Schema.NullOr(Schema.String),
      /** The pasted callback URL of a `complete` step, which carries the authorization code. */
      text: Schema.Redacted(Schema.String),
      values: Schema.Record(Schema.String, Schema.Redacted(Schema.String)),
    },
    success: AuthOutcome,
    invalidates: () => [AgentsEnvironmentTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ step, instanceId, flowId, interactionId, methodId, text, values }) => {
        const flow = { instanceId, flowId: flowId ?? "", interactionId: interactionId ?? "" };
        const effect =
          step === "start"
            ? api.startProviderAuthMethod({ instanceId, methodId })
            : step === "credentials"
              ? api.respondProviderAuth({
                  ...flow,
                  response: {
                    type: "credentials",
                    values: EffectRecord.map(values, Redacted.value),
                  },
                })
              : step === "complete"
                ? api.completeProviderAuth({
                    instanceId,
                    flowId: flowId ?? "",
                    callbackUrl: Redacted.value(text).trim(),
                  })
                : api.removeProviderAuthMethod({ instanceId, methodId: methodId ?? "" });
        return authOutcome(effect);
      };
    }),
  );
}

const InstallOutcome = Schema.Struct({
  state: Schema.NullOr(AgentsInstallState),
  error: Schema.NullOr(Schema.String),
});

export class RunProviderInstall extends Command.Service<RunProviderInstall>()(
  "settings-agents/RunProviderInstall",
  {
    args: {
      instanceId: ProviderInstanceId,
      cancelOperationId: Schema.NullOr(Schema.String),
    },
    success: InstallOutcome,
    invalidates: () => [AgentsEnvironmentTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ instanceId, cancelOperationId }) =>
        (cancelOperationId === null
          ? api.startProviderInstall(instanceId)
          : api.cancelProviderInstall({ instanceId, operationId: cancelOperationId })
        ).pipe(
          Effect.map((state) => ({ state, error: null })),
          Effect.catch((error) =>
            Effect.succeed({
              state: null,
              error: SettingsAgentsApi.settingsAgentsErrorText(error),
            }),
          ),
        );
    }),
  );
}

export class SearchAcpRegistry extends Query.Service<SearchAcpRegistry>()(
  "settings-agents/SearchAcpRegistry",
  {
    args: { query: Schema.String },
    success: Schema.Array(AgentsAcpAgent),
    error: Schema.String,
    staleTime: "5 minutes",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ query }) =>
        api
          .searchAcpRegistry(query)
          .pipe(Effect.mapError(SettingsAgentsApi.settingsAgentsErrorText));
    }),
  );
}

export class PrepareAcpAgent extends Command.Service<PrepareAcpAgent>()(
  "settings-agents/PrepareAcpAgent",
  { args: { agentId: Schema.String }, success: Outcome },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ agentId }) => outcome(api.prepareAcpAgent(agentId));
    }),
  );
}

export class UninstallAcpManagedBinary extends Command.Service<UninstallAcpManagedBinary>()(
  "settings-agents/UninstallAcpManagedBinary",
  { args: { agentId: Schema.String }, success: Outcome },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ agentId }) => outcome(api.uninstallAcpManagedBinary(agentId));
    }),
  );
}

export class GetAcpSessions extends Query.Service<GetAcpSessions>()(
  "settings-agents/GetAcpSessions",
  {
    args: {
      environmentId: Schema.NullOr(EnvironmentId),
      instanceId: ProviderInstanceId,
      projectId: ProjectId,
    },
    success: AgentsAcpSessions,
    error: Schema.String,
    staleTime: "30 seconds",
    tags: [AgentsAcpSessionsTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ instanceId, projectId }) =>
        api
          .listAcpSessions({ instanceId, projectId })
          .pipe(Effect.mapError(SettingsAgentsApi.settingsAgentsErrorText));
    }),
  );
}

export class RunAcpSessionAction extends Command.Service<RunAcpSessionAction>()(
  "settings-agents/RunAcpSessionAction",
  {
    args: {
      action: Schema.Literals(["import", "delete"]),
      instanceId: ProviderInstanceId,
      projectId: ProjectId,
      sessionId: Schema.String,
      title: Schema.NullOr(Schema.String),
    },
    success: Outcome,
    invalidates: () => [AgentsAcpSessionsTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ action, instanceId, projectId, sessionId, title }) =>
        outcome(
          action === "import"
            ? api.importAcpSession({ instanceId, projectId, sessionId, title })
            : api.deleteAcpSession({ instanceId, projectId, sessionId }),
        );
    }),
  );
}

export class GetTextGeneratorModels extends Query.Service<GetTextGeneratorModels>()(
  "settings-agents/GetTextGeneratorModels",
  {
    args: { environmentId: Schema.NullOr(EnvironmentId), id: ProviderInstanceId },
    success: Schema.Array(AgentsTextGeneratorModel),
    error: Schema.String,
    staleTime: "5 minutes",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ id }) =>
        api
          .listTextGeneratorModels({ id, refresh: false })
          .pipe(Effect.mapError(SettingsAgentsApi.settingsAgentsErrorText));
    }),
  );
}

const TextGeneratorCheck = Schema.Struct({
  modelCount: Schema.Number,
  error: Schema.NullOr(Schema.String),
});

/** Lists a generator's models with unsaved settings, which proves the endpoint and key first. */
export class CheckTextGenerator extends Command.Service<CheckTextGenerator>()(
  "settings-agents/CheckTextGenerator",
  {
    args: { id: ProviderInstanceId, config: Schema.Redacted(TextGeneratorConfig) },
    success: TextGeneratorCheck,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ id, config }) =>
        api.listTextGeneratorModels({ id, refresh: false, config: Redacted.value(config) }).pipe(
          Effect.map((models) => ({ modelCount: models.length, error: null })),
          Effect.catch((error) =>
            Effect.succeed({
              modelCount: 0,
              error: SettingsAgentsApi.settingsAgentsErrorText(error),
            }),
          ),
        );
    }),
  );
}
