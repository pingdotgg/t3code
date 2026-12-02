import {
  ACP_REGISTRY_MAX_AGENTS,
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  WS_METHODS,
  type ClientServerSettingsPatch,
  type ProviderAuthResponse,
  type ProviderAuthState,
  type ProviderInstallState,
  type ServerSettings,
  type TextGeneratorConfig,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";

import * as ServerConfig from "../../services/ServerConfig.ts";
import * as T3Rpc from "../../services/T3Rpc.ts";
import { agentsErrorText, type AgentsAuthState } from "./AgentsModel.ts";
import {
  AgentsConnectionError,
  makeAgentsServerConfig,
  type AgentsSettingsUnavailableError,
} from "./AgentsServerConfig.ts";
import type {
  AgentsAcpAgent,
  AgentsAcpSessions,
  AgentsInstallState,
  AgentsProviderSettings,
  AgentsTextGeneratorModel,
} from "./AgentsProvidersModel.ts";

type SettingsPatch = typeof ClientServerSettingsPatch.Type;

const PROVIDERS_REQUEST_LABELS = {
  saveServerSettings: msg("Setting not saved"),
  providerAuthUpdates: msg("Could not read sign-in state"),
  startProviderAuthMethod: msg("Provider sign-in failed"),
  respondProviderAuth: msg("Provider sign-in failed"),
  completeProviderAuth: msg("Could not finish sign-in"),
  removeProviderAuthMethod: msg("Could not remove sign-in method"),
  providerInstallUpdates: msg("Could not read install state"),
  startProviderInstall: msg("Install failed"),
  cancelProviderInstall: msg("Could not cancel install"),
  searchAcpRegistry: msg("Could not search the ACP Registry"),
  prepareAcpAgent: msg("Could not prepare the agent"),
  uninstallAcpManagedBinary: msg("Managed binary cleanup failed"),
  listAcpSessions: msg("Could not list ACP sessions"),
  importAcpSession: msg("Could not import ACP session"),
  deleteAcpSession: msg("Could not delete ACP session"),
  listTextGeneratorModels: msg("The model list couldn't load"),
} as const;

export class AgentsProvidersRequestError extends Schema.TaggedError<AgentsProvidersRequestError>()(
  "AgentsProvidersRequestError",
  {
    operation: Schema.Literals([
      "saveServerSettings",
      "providerAuthUpdates",
      "startProviderAuthMethod",
      "respondProviderAuth",
      "completeProviderAuth",
      "removeProviderAuthMethod",
      "providerInstallUpdates",
      "startProviderInstall",
      "cancelProviderInstall",
      "searchAcpRegistry",
      "prepareAcpAgent",
      "uninstallAcpManagedBinary",
      "listAcpSessions",
      "importAcpSession",
      "deleteAcpSession",
      "listTextGeneratorModels",
    ]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Provider settings request '${this.operation}' failed`;
  }
}

type AgentsProvidersError = AgentsProvidersRequestError | AgentsConnectionError;

/** What the Providers page shows for a failed request: `label: detail`, as before. */
export const agentsProvidersRequestErrorText = (error: AgentsProvidersRequestError) =>
  agentsErrorText(PROVIDERS_REQUEST_LABELS[error.operation])(error.cause);

/** The Providers page's half of SettingsAgentsApi: raw settings, setup flows and the ACP registry. */
export interface AgentsProvidersApi {
  readonly providerSettings: Effect.Effect<
    AgentsProviderSettings,
    AgentsConnectionError | AgentsSettingsUnavailableError
  >;
  readonly saveServerSettings: (patch: SettingsPatch) => Effect.Effect<void, AgentsProvidersError>;
  readonly providerAuthUpdates: (
    instanceId: ProviderInstanceId,
  ) => Stream.Stream<AgentsAuthState, AgentsProvidersError>;
  readonly startProviderAuthMethod: (input: {
    readonly instanceId: ProviderInstanceId;
    readonly methodId: string | null;
  }) => Effect.Effect<AgentsAuthState, AgentsProvidersError>;
  readonly respondProviderAuth: (input: {
    readonly instanceId: ProviderInstanceId;
    readonly flowId: string;
    readonly interactionId: string;
    readonly response: ProviderAuthResponse;
  }) => Effect.Effect<AgentsAuthState, AgentsProvidersError>;
  readonly completeProviderAuth: (input: {
    readonly instanceId: ProviderInstanceId;
    readonly flowId: string;
    readonly callbackUrl: string;
  }) => Effect.Effect<AgentsAuthState, AgentsProvidersError>;
  readonly removeProviderAuthMethod: (input: {
    readonly instanceId: ProviderInstanceId;
    readonly methodId: string;
  }) => Effect.Effect<AgentsAuthState, AgentsProvidersError>;
  readonly providerInstallUpdates: (
    instanceId: ProviderInstanceId,
  ) => Stream.Stream<AgentsInstallState, AgentsProvidersError>;
  readonly startProviderInstall: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<AgentsInstallState, AgentsProvidersError>;
  readonly cancelProviderInstall: (input: {
    readonly instanceId: ProviderInstanceId;
    readonly operationId: string;
  }) => Effect.Effect<AgentsInstallState, AgentsProvidersError>;
  readonly searchAcpRegistry: (
    query: string,
  ) => Effect.Effect<ReadonlyArray<AgentsAcpAgent>, AgentsProvidersError>;
  readonly prepareAcpAgent: (agentId: string) => Effect.Effect<void, AgentsProvidersError>;
  readonly uninstallAcpManagedBinary: (
    agentId: string,
  ) => Effect.Effect<void, AgentsProvidersError>;
  readonly listAcpSessions: (input: {
    readonly instanceId: ProviderInstanceId;
    readonly projectId: ProjectId;
  }) => Effect.Effect<AgentsAcpSessions, AgentsProvidersError>;
  readonly importAcpSession: (input: {
    readonly instanceId: ProviderInstanceId;
    readonly projectId: ProjectId;
    readonly sessionId: string;
    readonly title: string | null;
  }) => Effect.Effect<void, AgentsProvidersError>;
  readonly deleteAcpSession: (input: {
    readonly instanceId: ProviderInstanceId;
    readonly projectId: ProjectId;
    readonly sessionId: string;
  }) => Effect.Effect<void, AgentsProvidersError>;
  readonly listTextGeneratorModels: (input: {
    readonly id: ProviderInstanceId;
    readonly refresh: boolean;
    /** Unsaved settings to check before saving them. */
    readonly config?: TextGeneratorConfig | undefined;
  }) => Effect.Effect<ReadonlyArray<AgentsTextGeneratorModel>, AgentsProvidersError>;
}

export function projectAuthState(state: ProviderAuthState): AgentsAuthState {
  const interaction = state.interaction ?? null;
  const url =
    interaction?.type === "browser" || interaction?.type === "deviceCode"
      ? interaction.url
      : state.authorizationUrl;
  return {
    instanceId: state.instanceId,
    phase: state.phase,
    flowId: state.flowId,
    url,
    userCode: interaction?.type === "deviceCode" ? interaction.userCode : null,
    consentInteractionId:
      interaction?.type === "browser" && interaction.requiresConsent ? interaction.id : null,
    message: state.message,
    interactionType: interaction?.type ?? null,
    interactionId: interaction?.id ?? null,
    terminalOutput: interaction?.type === "terminal" ? interaction.output : "",
    terminalOutputOffset:
      interaction?.type === "terminal" ? (interaction.outputOffset ?? null) : null,
    credentialFields: interaction?.type === "credentials" ? interaction.fields : [],
    methods: (state.methods ?? []).map((method) => ({
      id: method.id,
      name: method.name,
      description: method.description,
      type: method.type,
      canRemove: method.canRemove === true,
      accountEmail: method.accountEmail ?? null,
    })),
  };
}

function projectInstallState(state: ProviderInstallState): AgentsInstallState {
  return {
    phase: state.phase,
    operationId: state.operationId,
    downloadedBytes: state.downloadedBytes,
    totalBytes: state.totalBytes,
    installedVersion: state.installedVersion,
    message: state.message ?? null,
  };
}

export const make = Effect.gen(function* () {
  const rpc = yield* T3Rpc.T3Rpc;
  const serverConfig = makeAgentsServerConfig((yield* ServerConfig.ServerConfig).config);
  const getClient = rpc.client.pipe(
    Effect.mapError((cause) => new AgentsConnectionError({ source: "rpc", cause })),
  );
  const call = <A, E>(
    operation: AgentsProvidersRequestError["operation"],
    run: (client: Effect.Success<typeof getClient>) => Effect.Effect<A, E>,
  ) =>
    getClient.pipe(
      Effect.flatMap((client) =>
        run(client).pipe(
          Effect.mapError((cause) => new AgentsProvidersRequestError({ operation, cause })),
        ),
      ),
    );
  const stream = <A, E>(
    operation: AgentsProvidersRequestError["operation"],
    run: (client: Effect.Success<typeof getClient>) => Stream.Stream<A, E>,
  ) =>
    Stream.unwrap(
      getClient.pipe(
        Effect.map((client) =>
          run(client).pipe(
            Stream.mapError((cause) => new AgentsProvidersRequestError({ operation, cause })),
          ),
        ),
      ),
    );

  const api: AgentsProvidersApi = {
    providerSettings: Effect.map(serverConfig.current, (config) => ({
      settings: config.settings,
      managedPolicy: config.managedPolicy ?? null,
      projectProviderOverrides:
        config.environment.capabilities.projectProviderInstanceOverrides === true,
    })),
    saveServerSettings: (patch) =>
      serverConfig.saved(
        call("saveServerSettings", (client) => client[WS_METHODS.serverUpdateSettings]({ patch })),
      ),
    providerAuthUpdates: (instanceId) =>
      stream("providerAuthUpdates", (client) =>
        client[WS_METHODS.providerAuthSubscribe]({ instanceId }).pipe(Stream.map(projectAuthState)),
      ),
    startProviderAuthMethod: ({ instanceId, methodId }) =>
      call("startProviderAuthMethod", (client) =>
        client[WS_METHODS.providerAuthStart]({
          instanceId,
          ...(methodId === null ? {} : { methodId }),
          callbackMode: "server",
        }).pipe(Effect.map(projectAuthState)),
      ),
    respondProviderAuth: ({ instanceId, flowId, interactionId, response }) =>
      call("respondProviderAuth", (client) =>
        client[WS_METHODS.providerAuthRespond]({
          instanceId,
          flowId,
          interactionId,
          response,
        }).pipe(Effect.map(projectAuthState)),
      ),
    completeProviderAuth: ({ instanceId, flowId, callbackUrl }) =>
      call("completeProviderAuth", (client) =>
        client[WS_METHODS.providerAuthComplete]({
          instanceId,
          flowId,
          callbackUrl,
        }).pipe(Effect.map(projectAuthState)),
      ),
    removeProviderAuthMethod: ({ instanceId, methodId }) =>
      call("removeProviderAuthMethod", (client) =>
        client[WS_METHODS.providerAuthRemoveMethod]({
          instanceId,
          methodId,
        }).pipe(Effect.map(projectAuthState)),
      ),
    providerInstallUpdates: (instanceId) =>
      stream("providerInstallUpdates", (client) =>
        client[WS_METHODS.providerInstallSubscribe]({ instanceId }).pipe(
          Stream.map(projectInstallState),
        ),
      ),
    startProviderInstall: (instanceId) =>
      call("startProviderInstall", (client) =>
        client[WS_METHODS.providerInstallStart]({ instanceId }).pipe(
          Effect.map(projectInstallState),
        ),
      ),
    cancelProviderInstall: ({ instanceId, operationId }) =>
      call("cancelProviderInstall", (client) =>
        client[WS_METHODS.providerInstallCancel]({
          instanceId,
          operationId,
        }).pipe(Effect.map(projectInstallState)),
      ),
    searchAcpRegistry: (query) =>
      call("searchAcpRegistry", (client) =>
        client[WS_METHODS.serverSearchAcpRegistry](
          query.trim() ? { query: query.trim() } : { query: "", limit: ACP_REGISTRY_MAX_AGENTS },
        ).pipe(
          Effect.map((result) =>
            result.agents.map((agent) => ({
              id: agent.id,
              name: agent.name,
              version: agent.version,
              description: agent.description,
              icon: agent.icon,
              website: agent.website ?? agent.repository,
            })),
          ),
        ),
      ),
    prepareAcpAgent: (agentId) =>
      call("prepareAcpAgent", (client) =>
        client[WS_METHODS.serverPrepareAcpRegistryAgent]({ agentId }).pipe(Effect.asVoid),
      ),
    uninstallAcpManagedBinary: (agentId) =>
      call("uninstallAcpManagedBinary", (client) =>
        client[WS_METHODS.serverUninstallAcpRegistryManagedBinary]({ agentId }).pipe(Effect.asVoid),
      ),
    listAcpSessions: ({ instanceId, projectId }) =>
      call("listAcpSessions", (client) =>
        client[WS_METHODS.serverListAcpRegistrySessions]({
          instanceId,
          projectId,
        }).pipe(
          Effect.map((result) => ({
            sessions: result.sessions.map((session) => ({
              sessionId: session.sessionId,
              cwd: session.cwd,
              title: session.title,
              updatedAt: session.updatedAt,
              importedThreadId: session.importedThreadId,
            })),
            canLoad: result.canLoad,
            canDelete: result.canDelete,
          })),
        ),
      ),
    importAcpSession: ({ instanceId, projectId, sessionId, title }) =>
      call("importAcpSession", (client) =>
        client[WS_METHODS.serverImportAcpRegistrySession]({
          instanceId,
          projectId,
          sessionId,
          ...(title ? { title } : {}),
        }).pipe(Effect.asVoid),
      ),
    deleteAcpSession: ({ instanceId, projectId, sessionId }) =>
      call("deleteAcpSession", (client) =>
        client[WS_METHODS.serverDeleteAcpRegistrySession]({
          instanceId,
          projectId,
          sessionId,
        }).pipe(Effect.asVoid),
      ),
    listTextGeneratorModels: ({ id, refresh, config }) =>
      call("listTextGeneratorModels", (client) =>
        client[WS_METHODS.serverListTextGeneratorModels]({
          id,
          refresh,
          ...(config === undefined ? {} : { config }),
        }).pipe(Effect.map((result) => result.models)),
      ),
  };
  return api;
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Applies a settings patch the way the server merges records: null deletes a key. */
export function applySettingsPatch(settings: ServerSettings, patch: SettingsPatch): ServerSettings {
  const next: Record<string, unknown> = { ...settings };
  for (const [key, value] of Object.entries(patch)) {
    const current = next[key];
    if (isRecord(value) && isRecord(current) && !("_tag" in value)) {
      const merged: Record<string, unknown> = { ...current };
      for (const [entry, entryValue] of Object.entries(value)) {
        if (entryValue === null) delete merged[entry];
        else merged[entry] = entryValue;
      }
      next[key] = merged;
    } else if (key === "setModelFavorites" && patch.setModelFavorites !== undefined) {
      const favorites = [...(settings.favorites ?? [])];
      for (const change of patch.setModelFavorites) {
        const without = favorites.filter(
          (entry) => !(entry.provider === change.provider && entry.model === change.model),
        );
        favorites.length = 0;
        favorites.push(...without);
        if (change.favorite) {
          favorites.push({ provider: change.provider, model: change.model });
        }
      }
      next["favorites"] = favorites;
    } else if (key === "setProviderModelOrder" && patch.setProviderModelOrder !== undefined) {
      const { provider, modelOrder } = patch.setProviderModelOrder;
      const preferences = { ...settings.providerModelPreferences };
      preferences[provider] = {
        hiddenModels: preferences[provider]?.hiddenModels ?? [],
        modelOrder,
      };
      next["providerModelPreferences"] = preferences;
    } else if (key !== "setModelsHidden") {
      next[key] = value;
    }
  }
  return next as ServerSettings;
}

export const makeMemory = Effect.gen(function* () {
  const settingsRef = yield* Ref.make<ServerSettings>(DEFAULT_SERVER_SETTINGS);
  const idle = (instanceId: ProviderInstanceId): AgentsAuthState => ({
    instanceId,
    phase: "idle",
    flowId: null,
    url: null,
    userCode: null,
    consentInteractionId: null,
    message: null,
  });
  const installIdle: AgentsInstallState = {
    phase: "idle",
    operationId: null,
    downloadedBytes: 0,
    totalBytes: null,
    installedVersion: null,
    message: null,
  };
  const sessionsRef = yield* Ref.make<AgentsAcpSessions>({
    sessions: [
      {
        sessionId: "session-1",
        cwd: "/repo",
        // oxlint-disable-next-line t3code/no-untranslated-copy -- memory fixture data, as a server would report it
        title: "Fix the flaky test",
        updatedAt: "2026-01-01T00:00:00.000Z",
        importedThreadId: null,
      },
    ],
    canLoad: true,
    canDelete: true,
  });
  const shape: AgentsProvidersApi = {
    providerSettings: Ref.get(settingsRef).pipe(
      Effect.map((settings) => ({ settings, managedPolicy: null, projectProviderOverrides: true })),
    ),
    saveServerSettings: (patch) =>
      Ref.update(settingsRef, (settings) => applySettingsPatch(settings, patch)),
    providerAuthUpdates: () => Stream.empty,
    startProviderAuthMethod: ({ instanceId }) =>
      Effect.succeed({
        ...idle(instanceId),
        phase: "waiting",
        flowId: "flow-terminal",
        interactionType: "terminal",
        interactionId: "terminal-1",
        terminalOutput: "Paste your code: ",
      }),
    respondProviderAuth: ({ instanceId, response }) =>
      Effect.succeed(
        response.type === "credentials"
          ? { ...idle(instanceId), phase: "succeeded" }
          : {
              ...idle(instanceId),
              phase: "waiting",
              flowId: "flow-terminal",
              interactionType: "terminal",
              interactionId: "terminal-1",
              terminalOutput: `Paste your code: ${response.type === "terminal" ? response.data : ""}`,
            },
      ),
    completeProviderAuth: ({ instanceId }) =>
      Effect.succeed({ ...idle(instanceId), phase: "succeeded" }),
    removeProviderAuthMethod: ({ instanceId }) => Effect.succeed(idle(instanceId)),
    providerInstallUpdates: () => Stream.empty,
    startProviderInstall: () =>
      Effect.succeed({ ...installIdle, phase: "succeeded", installedVersion: "1.0.0" }),
    cancelProviderInstall: () => Effect.succeed({ ...installIdle, phase: "cancelled" }),
    searchAcpRegistry: (query) =>
      Effect.succeed(
        [
          {
            id: "gemini",
            name: "Gemini CLI",
            version: "1.2.0",
            // oxlint-disable-next-line t3code/no-untranslated-copy -- memory fixture data, as a registry would report it
            description: "Google's coding agent",
            icon: null,
            website: null,
          },
          {
            id: "goose",
            name: "Goose",
            version: "0.9.0",
            // oxlint-disable-next-line t3code/no-untranslated-copy -- memory fixture data, as a registry would report it
            description: "An open agent",
            icon: null,
            website: null,
          },
        ].filter((agent) => agent.name.toLowerCase().includes(query.trim().toLowerCase())),
      ),
    prepareAcpAgent: () => Effect.void,
    uninstallAcpManagedBinary: () => Effect.void,
    listAcpSessions: () => Ref.get(sessionsRef),
    importAcpSession: ({ sessionId }) =>
      Ref.update(sessionsRef, (state) => ({
        ...state,
        sessions: state.sessions.map((session) =>
          session.sessionId === sessionId
            ? { ...session, importedThreadId: ThreadId.make("thread-imported") }
            : session,
        ),
      })),
    deleteAcpSession: ({ sessionId }) =>
      Ref.update(sessionsRef, (state) => ({
        ...state,
        sessions: state.sessions.filter((session) => session.sessionId !== sessionId),
      })),
    listTextGeneratorModels: () =>
      Effect.succeed([
        { id: "gpt-4o-mini", name: "GPT-4o mini" },
        { id: "llama-3", name: "Llama 3" },
      ]),
  };
  return shape;
});
