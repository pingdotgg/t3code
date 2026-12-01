import {
  readHostCredentialSettings,
  sourceControlClients,
} from "@t3tools/client-runtime/source-control-clients";
import {
  DEFAULT_SERVER_SETTINGS,
  IssueTrackerKind,
  ProviderInstanceId,
  SourceControlProviderKind,
  WS_METHODS,
  type ClientServerSettingsPatch,
  type IssueTrackerBindProjectInput,
  type IssueTrackerConnectInput,
  type IssueTrackerConnectionList,
  type ServerConfig as ServerConfigValue,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import * as ServerConfig from "../../services/ServerConfig.ts";
import * as T3Rpc from "../../services/T3Rpc.ts";
import { agentsErrorText } from "./AgentsModel.ts";
import {
  AgentsConnectionError,
  makeAgentsServerConfig,
  type AgentsSettingsUnavailableError,
} from "./AgentsServerConfig.ts";
import {
  SOURCE_CONTROL_INHERITANCE_KEYS,
  type AgentsHostCredentials,
  type AgentsModelChoice,
  type AgentsSignInPrompt,
  type AgentsSourceControlPatch,
  type AgentsSourceControlSettings,
} from "./AgentsSourceControlModel.ts";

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

const choice = (
  selection: { readonly instanceId: ProviderInstanceId; readonly model: string } | null,
): AgentsModelChoice | null =>
  selection === null ? null : { instanceId: selection.instanceId, model: selection.model };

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
          })),
      ),
    defaultAutoPull: settings.defaultAutoPull,
    removeAgentCreditsOnMerge: settings.removeAgentCreditsOnMerge,
    pullRequestMergeMethod: settings.pullRequestMergeMethod,
    credentials,
    hostSettings,
    issueTrackerAccounts: config.environment.capabilities.issueTrackerAccounts === true,
  };
}

const modelSelection = (value: AgentsModelChoice | null) =>
  value === null ? null : { instanceId: value.instanceId, model: value.model };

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

const MEMORY_CODEX = ProviderInstanceId.make("codex");

const MEMORY_SOURCE_CONTROL_SETTINGS: AgentsSourceControlSettings = {
  inheritance: Struct.pick(DEFAULT_SERVER_SETTINGS, SOURCE_CONTROL_INHERITANCE_KEYS),
  writingMode: "repo_conventions",
  customInstructions: "",
  followChangeRequestTemplates: true,
  reviewGuidesEnabled: false,
  reviewGuideInstructions: "",
  writerModel: null,
  reviewGuideModel: null,
  textGenerationModel: { instanceId: MEMORY_CODEX, model: "gpt-5-mini" },
  models: [
    { instanceId: MEMORY_CODEX, instanceLabel: "Codex", model: "gpt-5", modelName: "GPT-5" },
    {
      instanceId: MEMORY_CODEX,
      instanceLabel: "Codex",
      model: "gpt-5-mini",
      modelName: "GPT-5 mini",
    },
  ],
  defaultAutoPull: false,
  removeAgentCreditsOnMerge: false,
  pullRequestMergeMethod: null,
  credentials: { github: { hosts: {}, tokens: {}, signIns: {} } },
  hostSettings: {},
  issueTrackerAccounts: true,
};

const MEMORY_ISSUE_TRACKERS: IssueTrackerConnectionList = {
  trackers: [
    {
      tracker: IssueTrackerKind.make("linear"),
      displayName: "Linear",
      host: "linear.app",
      scopeNoun: "team",
      // oxlint-disable-next-line t3code/no-untranslated-copy -- memory fixture standing in for server-authored tracker metadata
      credential: { label: "Personal API key", helpUrl: "https://linear.app/settings/api" },
      connected: false,
      account: null,
      detail: null,
      scopes: [],
    },
  ],
  accounts: [],
  bindings: {},
  accountBindings: {},
};

/** Merges a sourceControlHosts patch the way the server does: per kind, patched fields whole. */
function mergeHosts(
  settings: AgentsSourceControlSettings,
  hosts: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
): AgentsSourceControlSettings {
  const credentials = { ...settings.credentials };
  const hostSettings = { ...settings.hostSettings };
  for (const [kind, fields] of Object.entries(hosts)) {
    const current = credentials[kind];
    if (current) {
      credentials[kind] = {
        hosts: (fields["hosts"] as AgentsHostCredentials["hosts"] | undefined) ?? current.hosts,
        tokens: fields["tokens"]
          ? Object.fromEntries(
              Object.entries(fields["tokens"] as Record<string, unknown>).filter(
                ([, value]) => value !== "",
              ),
            )
          : current.tokens,
        signIns: fields["signIns"]
          ? Object.fromEntries(
              Object.entries(fields["signIns"] as Record<string, string>).filter(
                ([, value]) => value !== "",
              ),
            )
          : current.signIns,
      };
    } else {
      hostSettings[kind] = { ...hostSettings[kind], ...fields };
    }
  }
  return { ...settings, credentials, hostSettings };
}

export const makeMemory = Effect.gen(function* () {
  const settingsRef = yield* Ref.make(MEMORY_SOURCE_CONTROL_SETTINGS);
  const trackersRef = yield* Ref.make(MEMORY_ISSUE_TRACKERS);
  return {
    sourceControlSettings: Ref.get(settingsRef),
    saveSourceControlSettings: (patch) =>
      Ref.update(settingsRef, (settings) => {
        const next: AgentsSourceControlSettings = {
          ...settings,
          writingMode: patch.writingStyle?.mode ?? settings.writingMode,
          customInstructions: patch.writingStyle?.customInstructions ?? settings.customInstructions,
          followChangeRequestTemplates:
            patch.writingStyle?.followChangeRequestTemplates ??
            settings.followChangeRequestTemplates,
          reviewGuidesEnabled: patch.reviewGuidesEnabled ?? settings.reviewGuidesEnabled,
          reviewGuideInstructions:
            patch.reviewGuideInstructions ?? settings.reviewGuideInstructions,
          writerModel: patch.writerModel === undefined ? settings.writerModel : patch.writerModel,
          reviewGuideModel:
            patch.reviewGuideModel === undefined
              ? settings.reviewGuideModel
              : patch.reviewGuideModel,
          defaultAutoPull: patch.defaultAutoPull ?? settings.defaultAutoPull,
          removeAgentCreditsOnMerge:
            patch.removeAgentCreditsOnMerge ?? settings.removeAgentCreditsOnMerge,
          pullRequestMergeMethod:
            patch.pullRequestMergeMethod === undefined
              ? settings.pullRequestMergeMethod
              : patch.pullRequestMergeMethod,
        };
        return patch.sourceControlHosts ? mergeHosts(next, patch.sourceControlHosts) : next;
      }),
    startSourceControlSignIn: () =>
      Effect.succeed({
        userCode: "ABCD-1234",
        verificationUri: "https://github.com/login/device",
        expiresAt: Date.UTC(2026, 0, 1, 0, 15),
      }),
    waitSourceControlSignIn: ({ provider, host }) =>
      Ref.update(settingsRef, (settings) =>
        mergeHosts(settings, { [provider]: { signIns: { [host]: "memory-session" } } }),
      ).pipe(Effect.as("octocat")),
    cancelSourceControlSignIn: () => Effect.void,
    issueTrackers: Ref.get(trackersRef),
    connectIssueTracker: (input) =>
      Ref.update(trackersRef, (list) => ({
        ...list,
        trackers: list.trackers.map((tracker) =>
          tracker.tracker === input.tracker
            ? {
                ...tracker,
                connected: input.token !== null,
                account: input.token === null ? null : "dev@example.com",
                scopes: input.token === null ? [] : [{ key: "ENG", name: "Engineering" }],
              }
            : tracker,
        ),
        ...(input.token === null ? { bindings: {} } : {}),
      })),
    bindIssueTrackerProject: (input) =>
      Ref.update(trackersRef, (list) => {
        const { [input.projectId]: _previous, ...rest } = list.bindings;
        return {
          ...list,
          bindings: input.binding === null ? rest : { ...rest, [input.projectId]: input.binding },
        };
      }),
  } satisfies AgentsSourceControlApi;
});
