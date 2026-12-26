import { ACP_REGISTRY_MAX_AGENTS } from "@t3tools/contracts/acpRegistry";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { ProjectId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  type ChatGptHandoffInput,
  type ChatGptReconnectProfile,
  type ChatGptTransferredProfile,
  type ProviderAuthResponse,
  type ProviderAuthState,
  type ProviderInstallState,
} from "@t3tools/contracts/providerSetup";
import {
  type ClientServerSettingsPatch,
  type ServerSettings,
  type TextGeneratorConfig,
} from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";

import * as Environments from "../Environments.ts";
import { DesktopBridgeRef } from "../../lib/desktop.ts";
import { openInNewTab } from "../../lib/openInNewTab.ts";
import { isLoopbackHost } from "@t3tools/shared/preview";
import * as ServerConfig from "../ServerConfig.ts";
import * as T3Rpc from "../T3Rpc.ts";
import { agentsErrorText, type AgentsAuthState } from "../../domain/settings/AgentsModel.ts";
import {
  AgentsConnectionError,
  makeAgentsServerConfig,
  type AgentsSettingsUnavailableError,
} from "../../domain/settings/AgentsServerConfig.ts";
import type {
  AgentsAcpAgent,
  AgentsAcpPrepared,
  AgentsAcpSessions,
  AgentsAcpConfigurableProvider,
  AgentsAcpImportResult,
  AgentsChatGptHandoff,
  AgentsInstallState,
  AgentsProviderSettings,
  AgentsSignInRouting,
  AgentsTextGeneratorModel,
} from "../../domain/settings/AgentsProvidersModel.ts";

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
  removeProviderInstallation: msg("Could not remove the downloaded runtime"),
  searchAcpRegistry: msg("Could not search the ACP Registry"),
  prepareAcpAgent: msg("Could not prepare the agent"),
  uninstallAcpManagedBinary: msg("Managed binary cleanup failed"),
  listAcpSessions: msg("Could not list ACP sessions"),
  importAcpSession: msg("Could not import ACP session"),
  deleteAcpSession: msg("Could not delete ACP session"),
  listAcpProviders: msg("Could not list ACP providers"),
  setAcpProvider: msg("Could not configure ACP provider"),
  disableAcpProvider: msg("Could not disable ACP provider"),
  logoutAcp: msg("Could not log out of ACP agent"),
  listTextGeneratorModels: msg("The model list couldn't load"),
  testTextGeneratorModel: msg("The environment request failed."),
  chatGptReconnectProfile: msg("Provider sign-in failed"),
  chatGptImportProfile: msg("Could not finish sign-in"),
  chatGptHandoffUpdates: msg("Could not read sign-in state"),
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
      "removeProviderInstallation",
      "searchAcpRegistry",
      "prepareAcpAgent",
      "uninstallAcpManagedBinary",
      "listAcpSessions",
      "importAcpSession",
      "deleteAcpSession",
      "listAcpProviders",
      "setAcpProvider",
      "disableAcpProvider",
      "logoutAcp",
      "listTextGeneratorModels",
      "testTextGeneratorModel",
      "chatGptReconnectProfile",
      "chatGptImportProfile",
      "chatGptHandoffUpdates",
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
    /** Where the provider's sign-in page sends the browser back to, as apps/web passes it. */
    readonly returnUrl?: string | undefined;
    /** `client` when the server can't receive the callback itself (a remote environment). */
    readonly callbackMode?: "client" | "server" | undefined;
  }) => Effect.Effect<AgentsAuthState, AgentsProvidersError>;
  /** How a ChatGPT sign-in for this environment returns, read when it starts (apps/web's readSignInRouting). */
  readonly signInRouting: Effect.Effect<AgentsSignInRouting>;
  /**
   * apps/web's readProviderAuthCallbackMode: `server` when this client runs on the server's
   * machine, so the vendor's page can reach its localhost, else `client`. Read when the sign-in
   * starts, since it can start long after the click.
   */
  readonly authCallbackMode: Effect.Effect<"server" | "client">;
  /** The instance's saved ChatGPT registration, for the primary environment to sign in with. */
  readonly chatGptReconnectProfile: (input: {
    readonly instanceId: ProviderInstanceId;
    readonly methodId: string;
  }) => Effect.Effect<ChatGptReconnectProfile | null, AgentsProvidersError>;
  /** Hands a profile the primary environment signed in to over to this instance. */
  readonly chatGptImportProfile: (input: {
    readonly instanceId: ProviderInstanceId;
    readonly profile: ChatGptTransferredProfile;
  }) => Effect.Effect<AgentsAuthState, AgentsProvidersError>;
  /** The primary environment's sign-in for another environment's instance, then its profile. */
  readonly chatGptHandoffUpdates: (
    primaryEnvironmentId: EnvironmentId,
    input: ChatGptHandoffInput,
  ) => Stream.Stream<AgentsChatGptHandoff, AgentsProvidersError>;
  /** This page's URL for a sign-in to return to, pointing back at `instanceId`'s settings. */
  readonly signInReturnUrl: (instanceId: ProviderInstanceId) => Effect.Effect<string>;
  /** Opens a provider's sign-in page: the system browser on desktop, a new tab otherwise. */
  readonly openSignInPage: (url: string) => Effect.Effect<boolean>;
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
  /** Removes the copy T3 Code downloaded itself, as apps/web's removeProviderInstallation. */
  readonly removeProviderInstallation: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<AgentsInstallState, AgentsProvidersError>;
  readonly searchAcpRegistry: (
    query: string,
  ) => Effect.Effect<ReadonlyArray<AgentsAcpAgent>, AgentsProvidersError>;
  readonly prepareAcpAgent: (
    agentId: string,
  ) => Effect.Effect<AgentsAcpPrepared, AgentsProvidersError>;
  readonly uninstallAcpManagedBinary: (
    agentId: string,
  ) => Effect.Effect<void, AgentsProvidersError>;
  readonly listAcpSessions: (input: {
    readonly instanceId: ProviderInstanceId;
    readonly projectId: ProjectId;
    /** The previous page's `nextCursor`; omitted for the first page. */
    readonly cursor?: string | undefined;
  }) => Effect.Effect<AgentsAcpSessions, AgentsProvidersError>;
  readonly importAcpSession: (input: {
    readonly instanceId: ProviderInstanceId;
    readonly projectId: ProjectId;
    readonly sessionId: string;
    readonly title: string | null;
    readonly updatedAt?: string | null | undefined;
  }) => Effect.Effect<AgentsAcpImportResult, AgentsProvidersError>;
  readonly deleteAcpSession: (input: {
    readonly instanceId: ProviderInstanceId;
    readonly projectId: ProjectId;
    readonly sessionId: string;
  }) => Effect.Effect<void, AgentsProvidersError>;
  readonly listAcpProviders: (input: {
    readonly instanceId: ProviderInstanceId;
    readonly projectId: ProjectId;
  }) => Effect.Effect<ReadonlyArray<AgentsAcpConfigurableProvider>, AgentsProvidersError>;
  readonly setAcpProvider: (input: {
    readonly instanceId: ProviderInstanceId;
    readonly projectId: ProjectId;
    readonly providerId: string;
    readonly apiType: string;
    readonly baseUrl: string;
    /** Write-only; omitted keeps the agent's current headers. */
    readonly headers?: Readonly<Record<string, string>> | undefined;
  }) => Effect.Effect<void, AgentsProvidersError>;
  readonly disableAcpProvider: (input: {
    readonly instanceId: ProviderInstanceId;
    readonly projectId: ProjectId;
    readonly providerId: string;
  }) => Effect.Effect<void, AgentsProvidersError>;
  readonly logoutAcp: (instanceId: ProviderInstanceId) => Effect.Effect<void, AgentsProvidersError>;
  readonly listTextGeneratorModels: (input: {
    readonly id: ProviderInstanceId;
    readonly refresh: boolean;
    /** Unsaved settings to check before saving them. */
    readonly config?: TextGeneratorConfig | undefined;
  }) => Effect.Effect<ReadonlyArray<AgentsTextGeneratorModel>, AgentsProvidersError>;
  /** Has a saved generator's model answer a tiny prompt, which proves key, endpoint and model. */
  readonly testTextGeneratorModel: (input: {
    readonly id: ProviderInstanceId;
    readonly model: string;
  }) => Effect.Effect<void, AgentsProvidersError>;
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
    version: state.version,
    source: state.source ?? null,
    executablePath: state.executablePath ?? null,
    canRemove: state.canRemove,
  };
}

export const make = Effect.gen(function* () {
  const desktopBridge = yield* DesktopBridgeRef;
  const rpc = yield* T3Rpc.T3Rpc;
  const environments = yield* Environments.Environments;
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

  const localEnvironment = Effect.gen(function* () {
    const environmentId = yield* rpc.environmentId;
    const entries = Option.getOrElse(
      yield* Stream.runHead(environments.entries),
      (): ReadonlyArray<Environments.EnvironmentEntry> => [],
    );
    return Environments.isLocalEnvironment(
      entries.find((entry) => entry.environmentId === environmentId),
    );
  });
  const authCallbackMode = Effect.map(localEnvironment, (local): "server" | "client" =>
    local ? "server" : "client",
  );

  const api: AgentsProvidersApi = {
    authCallbackMode,
    providerSettings: Effect.all([
      serverConfig.current,
      // apps/web gates provider edits and ACP session actions on this session's grants.
      rpc.environmentId.pipe(
        Effect.flatMap(environments.sessionGrants),
        Effect.map((grants) => grants.scopes),
        Effect.orElseSucceed((): ReadonlyArray<AuthEnvironmentScope> => []),
      ),
    ]).pipe(
      Effect.map(([config, scopes]) => ({
        settings: config.settings,
        managedPolicy: config.managedPolicy ?? null,
        projectProviderOverrides:
          config.environment.capabilities.projectProviderInstanceOverrides === true,
        scopes,
        canManageProviders: scopes.includes(AuthProvidersManageScope),
        canReadThreads: scopes.includes(AuthOrchestrationReadScope),
        canOperateThreads: scopes.includes(AuthOrchestrationOperateScope),
      })),
    ),
    saveServerSettings: (patch) =>
      serverConfig.saved(
        call("saveServerSettings", (client) => client[WS_METHODS.serverUpdateSettings]({ patch })),
      ),
    providerAuthUpdates: (instanceId) =>
      stream("providerAuthUpdates", (client) =>
        client[WS_METHODS.providerAuthSubscribe]({ instanceId }).pipe(Stream.map(projectAuthState)),
      ),
    startProviderAuthMethod: ({ instanceId, methodId, returnUrl, callbackMode }) =>
      Effect.flatMap(authCallbackMode, (localMode) =>
        call("startProviderAuthMethod", (client) =>
          client[WS_METHODS.providerAuthStart]({
            instanceId,
            ...(methodId === null ? {} : { methodId }),
            ...(returnUrl === undefined ? {} : { returnUrl }),
            callbackMode: callbackMode ?? localMode,
          }).pipe(Effect.map(projectAuthState)),
        ),
      ),
    signInReturnUrl: (instanceId) =>
      Effect.sync(() => {
        const url = new URL(window.location.href);
        if (url.pathname === "/settings/providers") url.searchParams.set("instanceId", instanceId);
        return url.toString();
      }),
    openSignInPage: (url) => {
      const bridge = desktopBridge;
      return bridge === undefined
        ? Effect.sync(() => openInNewTab(url))
        : Effect.promise(() => bridge.openExternal(url).catch(() => false));
    },
    signInRouting: Effect.gen(function* () {
      const environmentId = yield* rpc.environmentId;
      const entries = Option.getOrElse(
        yield* Stream.runHead(environments.entries),
        (): ReadonlyArray<Environments.EnvironmentEntry> => [],
      );
      const local = Environments.isLocalEnvironment(
        entries.find((entry) => entry.environmentId === environmentId),
      );
      const desktop = desktopBridge !== undefined;
      const clientCallback = !local || desktop;
      const primary = entries.find((entry) => entry.primary);
      const pageLocal =
        desktop || (typeof window !== "undefined" && isLoopbackHost(window.location.hostname));
      return {
        environmentId,
        clientCallback,
        remoteWeb: clientCallback && !desktop,
        primaryAuthEnvironmentId:
          !local &&
          primary !== undefined &&
          primary.environmentId !== environmentId &&
          primary.phase === "connected" &&
          Environments.isLocalEnvironment(primary) &&
          pageLocal
            ? primary.environmentId
            : null,
      };
    }),
    chatGptReconnectProfile: (input) =>
      call("chatGptReconnectProfile", (client) =>
        client[WS_METHODS.chatGptReconnectProfile](input),
      ),
    chatGptImportProfile: (input) =>
      call("chatGptImportProfile", (client) =>
        client[WS_METHODS.chatGptImportProfile](input).pipe(Effect.map(projectAuthState)),
      ),
    chatGptHandoffUpdates: (primaryEnvironmentId, input) =>
      Stream.unwrap(
        environments.rpc(primaryEnvironmentId).client.pipe(
          Effect.mapError((cause) => new AgentsConnectionError({ source: "rpc", cause })),
          Effect.map((client) =>
            client[WS_METHODS.chatGptHandoffSubscribe](input).pipe(
              Stream.map((state): AgentsChatGptHandoff =>
                state.phase === "auth"
                  ? { phase: "auth", state: projectAuthState(state.state) }
                  : state,
              ),
              Stream.mapError(
                (cause) =>
                  new AgentsProvidersRequestError({ operation: "chatGptHandoffUpdates", cause }),
              ),
            ),
          ),
        ),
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
    removeProviderInstallation: (instanceId) =>
      call("removeProviderInstallation", (client) =>
        client[WS_METHODS.providerInstallRemove]({ instanceId }).pipe(
          Effect.map(projectInstallState),
        ),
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
              website: agent.website,
              repository: agent.repository,
              distribution: agent.distribution,
            })),
          ),
        ),
      ),
    prepareAcpAgent: (agentId) =>
      call("prepareAcpAgent", (client) =>
        client[WS_METHODS.serverPrepareAcpRegistryAgent]({ agentId }).pipe(
          Effect.map(({ agentId: prepared, version, distribution }) => ({
            agentId: prepared,
            version,
            distribution,
          })),
        ),
      ),
    uninstallAcpManagedBinary: (agentId) =>
      call("uninstallAcpManagedBinary", (client) =>
        client[WS_METHODS.serverUninstallAcpRegistryManagedBinary]({ agentId }).pipe(Effect.asVoid),
      ),
    listAcpSessions: ({ instanceId, projectId, cursor }) =>
      call("listAcpSessions", (client) =>
        client[WS_METHODS.serverListAcpRegistrySessions]({
          instanceId,
          projectId,
          ...(cursor === undefined ? {} : { cursor }),
        }).pipe(
          Effect.map((result) => ({
            sessions: result.sessions.map((session) => ({
              sessionId: session.sessionId,
              cwd: session.cwd,
              title: session.title,
              updatedAt: session.updatedAt,
              importedThreadId: session.importedThreadId,
              ...(session.nativeHistoryPending === undefined
                ? {}
                : { nativeHistoryPending: session.nativeHistoryPending }),
            })),
            nextCursor: result.nextCursor,
            canLoad: result.canLoad,
            canResume: result.canResume,
            canDelete: result.canDelete,
          })),
        ),
      ),
    importAcpSession: ({ instanceId, projectId, sessionId, title, updatedAt }) =>
      call("importAcpSession", (client) =>
        client[WS_METHODS.serverImportAcpRegistrySession]({
          instanceId,
          projectId,
          sessionId,
          ...(title ? { title } : {}),
          ...(updatedAt ? { updatedAt } : {}),
        }).pipe(Effect.map(({ threadId, imported }) => ({ threadId, imported }))),
      ),
    deleteAcpSession: ({ instanceId, projectId, sessionId }) =>
      call("deleteAcpSession", (client) =>
        client[WS_METHODS.serverDeleteAcpRegistrySession]({
          instanceId,
          projectId,
          sessionId,
        }).pipe(Effect.asVoid),
      ),
    listAcpProviders: ({ instanceId, projectId }) =>
      call("listAcpProviders", (client) =>
        client[WS_METHODS.serverListAcpRegistryProviders]({ instanceId, projectId }).pipe(
          Effect.map((result) => result.providers),
        ),
      ),
    setAcpProvider: ({ instanceId, projectId, providerId, apiType, baseUrl, headers }) =>
      call("setAcpProvider", (client) =>
        client[WS_METHODS.serverSetAcpRegistryProvider]({
          instanceId,
          projectId,
          providerId,
          apiType,
          baseUrl,
          ...(headers === undefined ? {} : { headers }),
        }).pipe(Effect.asVoid),
      ),
    disableAcpProvider: ({ instanceId, projectId, providerId }) =>
      call("disableAcpProvider", (client) =>
        client[WS_METHODS.serverDisableAcpRegistryProvider]({
          instanceId,
          projectId,
          providerId,
        }).pipe(Effect.asVoid),
      ),
    logoutAcp: (instanceId) =>
      call("logoutAcp", (client) =>
        client[WS_METHODS.serverLogoutAcpRegistry]({ instanceId }).pipe(Effect.asVoid),
      ),
    listTextGeneratorModels: ({ id, refresh, config }) =>
      call("listTextGeneratorModels", (client) =>
        client[WS_METHODS.serverListTextGeneratorModels]({
          id,
          refresh,
          ...(config === undefined ? {} : { config }),
        }).pipe(Effect.map((result) => result.models)),
      ),
    testTextGeneratorModel: ({ id, model }) =>
      call("testTextGeneratorModel", (client) =>
        client[WS_METHODS.serverListTextGeneratorModels]({ id, test: true, model }).pipe(
          Effect.asVoid,
        ),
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
