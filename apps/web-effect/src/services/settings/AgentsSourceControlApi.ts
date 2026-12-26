import {
  readHostCredentialSettings,
  sourceControlClients,
} from "@t3tools/client-runtime/source-control-clients";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { type ClientServerSettingsPatch } from "@t3tools/contracts/settings";
import {
  type IssueTrackerBindProjectInput,
  type IssueTrackerConnectInput,
  type IssueTrackerConnectionList,
} from "@t3tools/contracts/issue";
import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isProviderCheckoutInvestigationCapable,
  type ServerConfig as ServerConfigValue,
} from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import * as ServerConfig from "../ServerConfig.ts";
import * as T3Rpc from "../T3Rpc.ts";
import { agentsErrorText } from "../../domain/settings/AgentsModel.ts";
import {
  AgentsConnectionError,
  makeAgentsServerConfig,
  type AgentsSettingsUnavailableError,
} from "../../domain/settings/AgentsServerConfig.ts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  PROJECT_MODEL_OVERRIDE_KEYS,
  SOURCE_CONTROL_INHERITANCE_KEYS,
  type AgentsHostCredentials,
  type AgentsModelChoice,
  type AgentsSignInPrompt,
  type AgentsSourceControlPatch,
  type AgentsSourceControlSettings,
} from "../../domain/settings/AgentsSourceControlModel.ts";
import { sparseSettingsReply } from "../serverSettingsWire.ts";

const SOURCE_CONTROL_REQUEST_LABELS = {
  saveSourceControlSettings: "Setting not saved",
  startSourceControlSignIn: "Could not start sign-in",
  waitSourceControlSignIn: "Sign-in did not finish",
  cancelSourceControlSignIn: "Could not cancel sign-in",
  issueTrackers: "Could not load issue trackers",
  connectIssueTracker: "Could not connect",
  bindIssueTrackerProject: "Could not link the project",
} as const;

export class AgentsSourceControlRequestError extends Schema.TaggedError<AgentsSourceControlRequestError>()(
  "AgentsSourceControlRequestError",
  {
    operation: Schema.Literals([
      "saveSourceControlSettings",
      "startSourceControlSignIn",
      "waitSourceControlSignIn",
      "cancelSourceControlSignIn",
      "issueTrackers",
      "connectIssueTracker",
      "bindIssueTrackerProject",
    ]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Source control settings request '${this.operation}' failed`;
  }
}

type AgentsSourceControlError = AgentsSourceControlRequestError | AgentsConnectionError;

/** What the Source Control page shows for a failed request: `label: detail`, as before. */
export const agentsSourceControlRequestErrorText = (error: AgentsSourceControlRequestError) =>
  agentsErrorText(SOURCE_CONTROL_REQUEST_LABELS[error.operation])(error.cause);

/** The Source Control page's half of SettingsAgentsApi. */
export interface AgentsSourceControlApi {
  readonly sourceControlSettings: Effect.Effect<
    AgentsSourceControlSettings,
    AgentsConnectionError | AgentsSettingsUnavailableError
  >;
  readonly saveSourceControlSettings: (
    patch: AgentsSourceControlPatch,
  ) => Effect.Effect<void, AgentsSourceControlError>;
  readonly startSourceControlSignIn: (input: {
    readonly provider: string;
    readonly host: string;
  }) => Effect.Effect<AgentsSignInPrompt, AgentsSourceControlError>;
  /** Resolves with the signed-in account once the user approves the app. */
  readonly waitSourceControlSignIn: (input: {
    readonly provider: string;
    readonly host: string;
  }) => Effect.Effect<string, AgentsSourceControlError>;
  readonly cancelSourceControlSignIn: (input: {
    readonly provider: string;
    readonly host: string;
  }) => Effect.Effect<void, AgentsSourceControlError>;
  readonly issueTrackers: Effect.Effect<IssueTrackerConnectionList, AgentsSourceControlError>;
  readonly connectIssueTracker: (
    input: IssueTrackerConnectInput,
  ) => Effect.Effect<void, AgentsSourceControlError>;
  readonly bindIssueTrackerProject: (
    input: IssueTrackerBindProjectInput,
  ) => Effect.Effect<void, AgentsSourceControlError>;
}

const choice = (selection: ModelSelection | null): AgentsModelChoice | null =>
  selection === null
    ? null
    : {
        instanceId: selection.instanceId,
        model: selection.model,
        ...(Array.isArray(selection.options) ? { options: selection.options } : {}),
      };

export function projectSourceControlSettings(
  config: ServerConfigValue,
): AgentsSourceControlSettings {
  const settings = config.settings;
  const credentials: Record<string, AgentsHostCredentials> = {};
  const hostSettings: Record<string, Readonly<Record<string, unknown>>> = {};
  for (const definition of sourceControlClients.definitions) {
    if (definition.credentials) {
      const saved = readHostCredentialSettings(settings, definition.kind);
      credentials[definition.kind] = {
        hosts: Object.fromEntries(
          Object.entries(saved.hosts).map(([host, entry]) => [
            host,
            entry.account === undefined
              ? { enabled: entry.enabled }
              : { enabled: entry.enabled, account: entry.account },
          ]),
        ),
        tokens: saved.tokens,
        signIns: saved.signIns,
      };
    } else if (definition.settings) {
      const raw = settings.sourceControlHosts[definition.kind];
      hostSettings[definition.kind] =
        raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    }
  }
  return {
    inheritance: Struct.pick(settings, SOURCE_CONTROL_INHERITANCE_KEYS),
    writingMode: settings.sourceControlWritingStyle.mode,
    customInstructions: settings.sourceControlWritingStyle.customInstructions,
    followChangeRequestTemplates: settings.sourceControlWritingStyle.followChangeRequestTemplates,
    reviewGuidesEnabled: settings.reviewGuidesEnabled,
    reviewGuideInstructions: settings.reviewGuideInstructions,
    writerModel: choice(settings.sourceControlWriterModelSelection),
    reviewGuideModel: choice(settings.reviewGuideModelSelection),
    textGenerationModel: choice(settings.textGenerationModelSelection),
    models: config.providers
      .filter((provider) => provider.enabled && provider.supportsTextGeneration !== false)
      .flatMap((provider) =>
        provider.models
          .filter((model) => model.supportsTextGeneration !== false)
          .map((model) => ({
            instanceId: provider.instanceId,
            instanceLabel: provider.displayName ?? provider.driver,
            model: model.slug,
            modelName: model.name,
            driver: provider.driver,
            investigatesCheckout: isProviderCheckoutInvestigationCapable(provider),
          })),
      ),
    textGeneratorIds: Object.entries(settings.textGenerators)
      .filter(([, generator]) => generator.enabled)
      .map(([id]) => ProviderInstanceId.make(id)),
    textGenerators: Object.entries(settings.textGenerators).map(([id, generator]) => ({
      instanceId: ProviderInstanceId.make(id),
      kind: generator.kind,
      baseUrl: generator.baseUrl,
      enabled: generator.enabled,
    })),
    unusableProjectModels: Object.fromEntries(
      Object.entries(settings.projectSettingsOverrides).flatMap(([projectId, overrides]) => {
        const { sources } = resolveProjectSettings(settings, ProjectId.make(projectId));
        const unusable = PROJECT_MODEL_OVERRIDE_KEYS.filter(
          (key) => overrides?.[key] != null && sources[key] !== "project",
        );
        return unusable.length === 0 ? [] : [[projectId, unusable]];
      }),
    ),
    defaultAutoPull: settings.defaultAutoPull,
    removeAgentCreditsOnMerge: settings.removeAgentCreditsOnMerge,
    pullRequestMergeMethod: settings.pullRequestMergeMethod,
    credentials,
    hostSettings,
    issueTrackerAccounts: config.environment.capabilities.issueTrackerAccounts === true,
    managedBy: Object.fromEntries(
      [...SOURCE_CONTROL_INHERITANCE_KEYS, "sourceControlHosts"].flatMap((key) => {
        const policy = config.managedPolicy;
        return policy !== undefined && isManagedSettingPath(policy, key)
          ? [[key, policy.organization] as const]
          : [];
      }),
    ),
  };
}

const modelSelection = (value: AgentsModelChoice | null) =>
  value === null
    ? null
    : {
        instanceId: value.instanceId,
        model: value.model,
        ...(value.options === undefined || value.options.length === 0
          ? {}
          : { options: value.options }),
      };

function brandSourceControlPatch(
  patch: AgentsSourceControlPatch,
): typeof ClientServerSettingsPatch.Type {
  return {
    ...(patch.writingStyle === undefined ? {} : { sourceControlWritingStyle: patch.writingStyle }),
    ...(patch.reviewGuidesEnabled === undefined
      ? {}
      : { reviewGuidesEnabled: patch.reviewGuidesEnabled }),
    ...(patch.reviewGuideInstructions === undefined
      ? {}
      : { reviewGuideInstructions: patch.reviewGuideInstructions }),
    ...(patch.writerModel === undefined
      ? {}
      : { sourceControlWriterModelSelection: modelSelection(patch.writerModel) }),
    ...(patch.reviewGuideModel === undefined
      ? {}
      : { reviewGuideModelSelection: modelSelection(patch.reviewGuideModel) }),
    ...(patch.defaultAutoPull === undefined ? {} : { defaultAutoPull: patch.defaultAutoPull }),
    ...(patch.removeAgentCreditsOnMerge === undefined
      ? {}
      : { removeAgentCreditsOnMerge: patch.removeAgentCreditsOnMerge }),
    ...(patch.pullRequestMergeMethod === undefined
      ? {}
      : { pullRequestMergeMethod: patch.pullRequestMergeMethod }),
    ...(patch.sourceControlHosts === undefined
      ? {}
      : { sourceControlHosts: patch.sourceControlHosts }),
  } as typeof ClientServerSettingsPatch.Type;
}

const signInInput = (input: { readonly provider: string; readonly host: string }) => ({
  provider: SourceControlProviderKind.make(input.provider),
  host: input.host,
});

export const make = Effect.gen(function* () {
  const rpc = yield* T3Rpc.T3Rpc;
  const serverConfig = makeAgentsServerConfig((yield* ServerConfig.ServerConfig).config);
  const getClient = rpc.client.pipe(
    Effect.mapError((cause) => new AgentsConnectionError({ source: "rpc", cause })),
  );
  const api: AgentsSourceControlApi = {
    sourceControlSettings: Effect.map(serverConfig.current, projectSourceControlSettings),
    saveSourceControlSettings: Effect.fn("SettingsAgentsApi.saveSourceControlSettings")(function* (
      patch: AgentsSourceControlPatch,
    ) {
      const client = yield* getClient;
      yield* serverConfig.saved(
        client[WS_METHODS.serverUpdateSettings]({
          patch: brandSourceControlPatch(patch),
          ...sparseSettingsReply,
        }).pipe(
          Effect.mapError(
            (cause) =>
              new AgentsSourceControlRequestError({
                operation: "saveSourceControlSettings",
                cause,
              }),
          ),
        ),
      );
    }),
    startSourceControlSignIn: Effect.fn("SettingsAgentsApi.startSourceControlSignIn")(
      function* (input: { readonly provider: string; readonly host: string }) {
        const client = yield* getClient;
        const prompt = yield* client[WS_METHODS.sourceControlSignInStart](signInInput(input)).pipe(
          Effect.mapError(
            (cause) =>
              new AgentsSourceControlRequestError({ operation: "startSourceControlSignIn", cause }),
          ),
        );
        return {
          userCode: prompt.userCode,
          verificationUri: prompt.verificationUri,
          expiresAt: prompt.expiresAt,
        };
      },
    ),
    waitSourceControlSignIn: Effect.fn("SettingsAgentsApi.waitSourceControlSignIn")(
      function* (input: { readonly provider: string; readonly host: string }) {
        const client = yield* getClient;
        const result = yield* client[WS_METHODS.sourceControlSignInWait](signInInput(input)).pipe(
          Effect.mapError(
            (cause) =>
              new AgentsSourceControlRequestError({ operation: "waitSourceControlSignIn", cause }),
          ),
        );
        return result.account;
      },
    ),
    cancelSourceControlSignIn: Effect.fn("SettingsAgentsApi.cancelSourceControlSignIn")(
      function* (input: { readonly provider: string; readonly host: string }) {
        const client = yield* getClient;
        yield* client[WS_METHODS.sourceControlSignInCancel](signInInput(input)).pipe(
          Effect.mapError(
            (cause) =>
              new AgentsSourceControlRequestError({
                operation: "cancelSourceControlSignIn",
                cause,
              }),
          ),
        );
      },
    ),
    issueTrackers: Effect.gen(function* () {
      const client = yield* getClient;
      return yield* client[WS_METHODS.issueTrackersList]({}).pipe(
        Effect.mapError(
          (cause) => new AgentsSourceControlRequestError({ operation: "issueTrackers", cause }),
        ),
      );
    }),
    connectIssueTracker: Effect.fn("SettingsAgentsApi.connectIssueTracker")(function* (
      input: IssueTrackerConnectInput,
    ) {
      const client = yield* getClient;
      yield* client[WS_METHODS.issueTrackersConnect](input).pipe(
        Effect.mapError(
          (cause) =>
            new AgentsSourceControlRequestError({ operation: "connectIssueTracker", cause }),
        ),
      );
    }),
    bindIssueTrackerProject: Effect.fn("SettingsAgentsApi.bindIssueTrackerProject")(function* (
      input: IssueTrackerBindProjectInput,
    ) {
      const client = yield* getClient;
      yield* client[WS_METHODS.issueTrackersBindProject](input).pipe(
        Effect.mapError(
          (cause) =>
            new AgentsSourceControlRequestError({ operation: "bindIssueTrackerProject", cause }),
        ),
      );
    }),
  };
  return api;
});
