import { sourceControlProviderName } from "@t3tools/client-runtime/source-control-clients";
import { providerSignOutBlocked } from "@t3tools/client-runtime/provider-sign-in";
import { environmentAccessLists } from "@t3tools/client-runtime/environment-access";
import { AuthOtherClientSessionsRevokeResult } from "@t3tools/contracts/environmentHttp";
import {
  AuthPairingCredentialResult,
  mcpClientScopes,
  type AuthAccessSnapshot,
  type AuthClientMetadata,
  type AuthGrantScope,
  type AuthMcpClientAccess,
} from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceMutation,
} from "@t3tools/contracts/providerInstance";
import { ClientServerSettingsPatch } from "@t3tools/contracts/settings";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { type DeviceServiceState } from "@t3tools/contracts/device";
import { type PeerLinkSummary } from "@t3tools/contracts/peerLink";
import { type SecretReference } from "@t3tools/contracts/secretReference";
import { type SecretSourceCheckResult } from "@t3tools/contracts/settingsSecretValue";
import {
  type ServerConfig as ServerConfigValue,
  type ServerProvider,
} from "@t3tools/contracts/server";
import { type SourceControlDiscoveryResult } from "@t3tools/contracts/sourceControl";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { mSource, msg } from "gt-i18n";

import {
  agentsErrorText,
  providerInstanceFieldsDropped,
  secretSourcesOf,
  type AgentsAccess,
  type AgentsAuthState,
  type AgentsCreatedPairing,
  type AgentsDeviceState,
  type AgentsEnvironment,
  type AgentsLiveProvider,
  type AgentsMcpCode,
  type AgentsPeerLink,
  type AgentsSettingsPatch,
  type AgentsSourceControl,
  type AgentsSourceControlItem,
} from "../domain/settings/AgentsModel.ts";
import * as AgentsDevicesApi from "./settings/AgentsDevicesApi.ts";
import * as AgentsMcpToolsApi from "./settings/AgentsMcpToolsApi.ts";
import * as AgentsProvidersApi from "./settings/AgentsProvidersApi.ts";
import * as AgentsSourceControlApi from "./settings/AgentsSourceControlApi.ts";
import { secretProviderUses } from "../domain/settings/AgentsSecretUses.ts";
import {
  AgentsConnectionError,
  agentsConnectionErrorText,
  makeAgentsServerConfig,
  AgentsSettingsUnavailableError,
} from "../domain/settings/AgentsServerConfig.ts";
import * as ServerConfig from "./ServerConfig.ts";
import * as T3Rpc from "./T3Rpc.ts";
import { sparseSettingsReply } from "./serverSettingsWire.ts";

export interface AgentsDeviceConfigure {
  readonly enabled?: boolean;
  readonly agentAccessEnabled?: boolean;
}

const AGENTS_REQUEST_LABELS = {
  updateSettings: "Setting not saved",
  mutateProviderInstance: "Could not update provider instance",
  refreshProviders: "Could not refresh providers",
  updateProvider: "Could not update provider",
  providerAuthState: "Could not read sign-in state",
  startProviderAuth: "Provider sign-in failed",
  acceptProviderAuthBrowser: "Provider sign-in failed",
  cancelProviderAuth: "Could not cancel sign-in",
  logoutProvider: "Could not sign out",
  access: "Could not load access",
  createPairingLink: "Could not create pairing URL",
  revokePairingLink: "Could not revoke pairing link",
  revokeClientSession: "Could not revoke client",
  revokeOtherClientSessions: "Could not revoke other clients",
  approveConnectDevice: "Could not approve the device",
  revokeConnectDevice: "Could not revoke device",
  mintMcpCode: "Could not get a code",
  peerLinks: "Could not load linked environments",
  unlinkPeer: "Could not unlink environment",
  linkPeer: "Could not link environment",
  listDevices: "Could not load devices",
  configureDevices: "Device settings not saved",
  sourceControl: "Could not scan the server environment",
  checkSecretSource: "Could not reach the server",
} as const;

export class SettingsAgentsRequestError extends Schema.TaggedError<SettingsAgentsRequestError>()(
  "SettingsAgentsRequestError",
  {
    operation: Schema.Literals([
      "updateSettings",
      "mutateProviderInstance",
      "refreshProviders",
      "updateProvider",
      "providerAuthState",
      "startProviderAuth",
      "acceptProviderAuthBrowser",
      "cancelProviderAuth",
      "logoutProvider",
      "access",
      "createPairingLink",
      "revokePairingLink",
      "revokeClientSession",
      "revokeOtherClientSessions",
      "approveConnectDevice",
      "revokeConnectDevice",
      "mintMcpCode",
      "peerLinks",
      "unlinkPeer",
      "linkPeer",
      "listDevices",
      "configureDevices",
      "sourceControl",
      "checkSecretSource",
    ]),
    instanceId: Schema.optional(ProviderInstanceId),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const instance = this.instanceId === undefined ? "" : ` for provider ${this.instanceId}`;
    return `Agents settings request '${this.operation}' failed${instance}`;
  }
}

/** The server saved a provider instance without a field it was sent: it predates that setting. */
export class AgentsProviderSettingUnsupportedError extends Schema.TaggedError<AgentsProviderSettingUnsupportedError>()(
  "AgentsProviderSettingUnsupportedError",
  { instanceId: ProviderInstanceId },
) {
  override get message(): string {
    return "This environment does not support this setting. Update T3 Code on it.";
  }
}

/** Every failure a SettingsAgentsApi operation reports. */
export const SettingsAgentsError = Schema.Union([
  SettingsAgentsRequestError,
  AgentsDevicesApi.AgentsDevicesRequestError,
  AgentsDevicesApi.AgentsClipboardError,
  AgentsProvidersApi.AgentsProvidersRequestError,
  AgentsSourceControlApi.AgentsSourceControlRequestError,
  AgentsMcpToolsApi.AgentsMcpToolsRequestError,
  AgentsConnectionError,
  AgentsSettingsUnavailableError,
  AgentsProviderSettingUnsupportedError,
]);
export type SettingsAgentsError = typeof SettingsAgentsError.Type;

/** The text the Agents pages show for a failure, unchanged from the string errors it replaced. */
export const settingsAgentsErrorText = (error: SettingsAgentsError): string => {
  switch (error._tag) {
    case "SettingsAgentsRequestError":
      return agentsErrorText(AGENTS_REQUEST_LABELS[error.operation])(error.cause);
    case "AgentsDevicesRequestError":
      return AgentsDevicesApi.agentsDevicesRequestErrorText(error);
    case "AgentsProvidersRequestError":
      return AgentsProvidersApi.agentsProvidersRequestErrorText(error);
    case "AgentsSourceControlRequestError":
      return AgentsSourceControlApi.agentsSourceControlRequestErrorText(error);
    case "AgentsMcpToolsRequestError":
      return AgentsMcpToolsApi.agentsMcpToolsRequestErrorText(error);
    case "AgentsClipboardError":
      return error.message;
    case "AgentsProviderSettingUnsupportedError":
      return agentsErrorText(AGENTS_REQUEST_LABELS.mutateProviderInstance)(
        mSource(msg("This environment does not support this setting. Update T3 Code on it.")),
      );
    case "AgentsConnectionError":
    case "AgentsSettingsUnavailableError":
      return agentsConnectionErrorText(error);
  }
};

type RequestError = SettingsAgentsRequestError | AgentsConnectionError;

export class SettingsAgentsApi extends Context.Service<
  SettingsAgentsApi,
  AgentsDevicesApi.AgentsDevicesApi &
    AgentsSourceControlApi.AgentsSourceControlApi &
    AgentsMcpToolsApi.AgentsMcpToolsApi &
    AgentsProvidersApi.AgentsProvidersApi & {
      readonly environment: Effect.Effect<
        AgentsEnvironment,
        AgentsConnectionError | AgentsSettingsUnavailableError
      >;
      readonly updateSettings: (patch: AgentsSettingsPatch) => Effect.Effect<void, RequestError>;
      /** `patch` saves with it, as turning off the text generation provider resets that choice. */
      readonly mutateProviderInstance: (
        mutation: ProviderInstanceMutation,
        patch?: typeof ClientServerSettingsPatch.Type,
      ) => Effect.Effect<void, RequestError | AgentsProviderSettingUnsupportedError>;
      /** `reloadSecrets` also reads the providers' secrets again, as a manual Refresh does. */
      readonly refreshProviders: (
        instanceId: ProviderInstanceId | null,
        options?: { readonly reloadSecrets?: boolean },
      ) => Effect.Effect<void, RequestError>;
      readonly updateProvider: (input: {
        readonly driver: string;
        readonly instanceId: ProviderInstanceId;
        /** A compatibility advisory's recommended version, installed instead of the latest. */
        readonly targetVersion?: string | undefined;
      }) => Effect.Effect<void, RequestError>;
      readonly providerAuthState: (
        instanceId: ProviderInstanceId,
      ) => Effect.Effect<AgentsAuthState, RequestError>;
      readonly startProviderAuth: (
        instanceId: ProviderInstanceId,
      ) => Effect.Effect<AgentsAuthState, RequestError>;
      readonly acceptProviderAuthBrowser: (input: {
        readonly instanceId: ProviderInstanceId;
        readonly flowId: string;
        readonly interactionId: string;
      }) => Effect.Effect<AgentsAuthState, RequestError>;
      readonly cancelProviderAuth: (input: {
        readonly instanceId: ProviderInstanceId;
        readonly flowId: string;
      }) => Effect.Effect<AgentsAuthState, RequestError>;
      readonly logoutProvider: (
        instanceId: ProviderInstanceId,
      ) => Effect.Effect<AgentsAuthState, RequestError>;
      readonly access: Effect.Effect<AgentsAccess, RequestError>;
      /** The access snapshot as the server sends it; null when its stream ends without one. */
      readonly accessSnapshot: Effect.Effect<AuthAccessSnapshot | null, RequestError>;
      readonly createPairingLink: (input: {
        readonly label: string | null;
        readonly scopes: ReadonlyArray<AuthGrantScope>;
      }) => Effect.Effect<AgentsCreatedPairing, RequestError>;
      readonly revokePairingLink: (id: string) => Effect.Effect<void, RequestError>;
      readonly revokeClientSession: (sessionId: string) => Effect.Effect<void, RequestError>;
      readonly revokeOtherClientSessions: Effect.Effect<number, RequestError>;
      readonly approveConnectDevice: (pairingLinkId: string) => Effect.Effect<void, RequestError>;
      readonly revokeConnectDevice: (
        proofKeyThumbprint: string,
      ) => Effect.Effect<void, RequestError>;
      readonly peerLinks: Effect.Effect<ReadonlyArray<AgentsPeerLink>, RequestError>;
      /** The same links as the server reports them, for the environments map. */
      readonly peerLinkSummaries: Effect.Effect<ReadonlyArray<PeerLinkSummary>, RequestError>;
      readonly unlinkPeer: (environmentId: EnvironmentId) => Effect.Effect<void, RequestError>;
      readonly linkPeer: (input: {
        readonly url: string;
        readonly pairingCode: string;
        readonly access: AuthMcpClientAccess;
        /** More addresses for the same machine, tried after `url`. */
        readonly alternateUrls?: ReadonlyArray<string>;
        /** The machine the user picked; addresses answering as another one are skipped. */
        readonly expectedEnvironmentId?: EnvironmentId;
        readonly expectedLabel?: string;
      }) => Effect.Effect<void, RequestError>;
      readonly devices: Effect.Effect<AgentsDeviceState, RequestError>;
      readonly configureDevices: (
        input: AgentsDeviceConfigure,
      ) => Effect.Effect<void, RequestError>;
      readonly inspectDeviceTools: Effect.Effect<void, RequestError>;
      readonly updateDeviceTool: (tool: "hub" | "agent") => Effect.Effect<void, RequestError>;
      readonly sourceControl: Effect.Effect<AgentsSourceControl, RequestError>;
      readonly mintMcpCode: (
        access: AuthMcpClientAccess,
      ) => Effect.Effect<AgentsMcpCode, RequestError>;
      /** Resolves a secret reference on the server, so a typo shows before a provider starts. */
      readonly checkSecretSource: (
        source: SecretReference,
      ) => Effect.Effect<SecretSourceCheckResult, RequestError>;
    }
>()("@t3tools/web-effect/services/SettingsAgentsApi") {}

const iso = (value: DateTime.DateTime) => DateTime.formatIso(value);

function projectLiveProvider(provider: ServerProvider): AgentsLiveProvider {
  return {
    instanceId: provider.instanceId,
    driver: provider.driver,
    displayName: provider.displayName ?? null,
    status: provider.status,
    enabled: provider.enabled,
    installed: provider.installed,
    version: provider.version,
    message: provider.message ?? null,
    checkedAt: provider.checkedAt,
    canInstall: provider.setup?.canInstall === true,
    managedRuntime: provider.runtimePaths !== undefined,
    authStatus: provider.auth.status,
    authType: provider.auth.type ?? null,
    authLabel: provider.auth.label ?? null,
    authEmail: provider.auth.email ?? null,
    canLogout: provider.auth.canLogout === true,
    signOutBlocked: providerSignOutBlocked(provider),
    canAuthenticate: provider.setup?.canAuthenticate === true,
    documentationUrl: provider.setup?.documentationUrl ?? null,
    models: provider.models.map((model) => ({
      slug: model.slug,
      name: model.name,
      isCustom: model.isCustom,
      fastMode: (model.capabilities?.optionDescriptors ?? []).some(
        (descriptor) =>
          descriptor.id === "fastMode" ||
          (descriptor.id === "serviceTier" &&
            descriptor.type === "select" &&
            descriptor.options.some((option) => option.id === "fast" || option.label === "Fast")),
      ),
    })),
    skills: provider.skills.map((skill) => ({
      name: skill.displayName ?? skill.name,
      description: skill.shortDescription ?? skill.description ?? null,
      enabled: skill.enabled,
    })),
    slashCommandCount: provider.slashCommands.length,
    ...(provider.supportsTextGeneration === undefined
      ? {}
      : { supportsTextGeneration: provider.supportsTextGeneration }),
    versionAdvisory: provider.versionAdvisory
      ? {
          status: provider.versionAdvisory.status,
          currentVersion: provider.versionAdvisory.currentVersion,
          latestVersion: provider.versionAdvisory.latestVersion,
          updateCommand: provider.versionAdvisory.updateCommand,
          canUpdate: provider.versionAdvisory.canUpdate,
          message: provider.versionAdvisory.message,
        }
      : null,
    compatibilityStatus: provider.compatibilityAdvisory?.status ?? null,
    compatibilityMessage: provider.compatibilityAdvisory?.message ?? null,
    updateStatus: provider.updateState?.status ?? null,
    updateMessage: provider.updateState?.message ?? null,
  };
}

function readAccount(config: unknown): string | null {
  if (config === null || typeof config !== "object" || !("account" in config)) return null;
  return typeof config.account === "string" ? config.account : null;
}

/** Projects a server config into the fields the Agents sections show. */
export function projectAgentsEnvironment(config: ServerConfigValue): AgentsEnvironment {
  const settings = config.settings;
  return {
    environmentId: config.environment.environmentId,
    environmentLabel: config.environment.label,
    serverVersion: config.environment.serverVersion,
    platform: config.environment.platform.os,
    cwd: config.cwd,
    providers: config.providers.map(projectLiveProvider),
    serverProviders: config.providers,
    providerInstances: settings.providerInstances,
    hiddenModels: Record.map(
      settings.providerModelPreferences ?? {},
      (preferences) => preferences.hiddenModels,
    ),
    secretProviderSettings: config.secretProviderSettings === true,
    // apps/web's useSecretSources: none where the server cannot read references.
    secretSources: secretSourcesOf(config),
    secretSourceCheck: config.environment.capabilities.secretSourceCheck === true,
    textGeneratorUpdates: config.environment.capabilities.textGeneratorUpdates === true,
    secretProviders: Record.collect(settings.secretProviders, (id, provider) => ({
      id,
      kind: provider.kind,
      label: provider.label,
      account: readAccount(provider.config),
      uses: secretProviderUses(settings, id),
    })),
    enableAgentBrowserAccess: settings.enableAgentBrowserAccess,
    enableDeviceSupport: settings.enableDeviceSupport,
    enableAgentDeviceAccess: settings.enableAgentDeviceAccess,
    projectSettingsOverrides: settings.projectSettingsOverrides,
    offeredSourceControlProviders: settings.offeredSourceControlProviders,
  };
}

// apps/web's describeConnectDeviceClient: a device can claim anything, so its code is what to trust.
function describeConnectClient(client: AuthClientMetadata | undefined): string | null {
  const bits = [client?.label, client?.os, client?.browser, client?.ipAddress].filter(
    (value): value is string => value !== undefined && value.length > 0,
  );
  return bits.length > 0 ? [...new Set(bits)].join(" · ") : null;
}

function projectAccess(snapshot: AuthAccessSnapshot): AgentsAccess {
  return {
    lists: environmentAccessLists(snapshot),
    pairingLinks: snapshot.pairingLinks.map((link) => ({
      id: link.id,
      label: link.label ?? null,
      scopes: link.permissions ?? link.scopes,
      createdAt: iso(link.createdAt),
      expiresAt: iso(link.expiresAt),
      ...(link.connectDeviceRequest
        ? {
            connectRequest: {
              verificationCode: link.connectDeviceRequest.verificationCode,
              client: describeConnectClient(link.connectDeviceRequest.client),
            },
          }
        : {}),
    })),
    clientSessions: snapshot.clientSessions.map((session) => ({
      sessionId: session.sessionId,
      // apps/web's AuthorizedClientsSettings label: the client's own, else OS · browser.
      label:
        session.client.label ??
        ([session.client.os, session.client.browser].filter(Boolean).join(" · ") ||
          session.subject),
      deviceType: session.client.deviceType,
      deviceInfo: [
        session.client.os ?? null,
        session.client.browser ?? null,
        session.client.ipAddress ?? null,
      ].filter((value): value is string => value !== null),
      detail: session.client.ipAddress ?? null,
      method: session.method,
      scopes: session.permissions ?? session.scopes,
      issuedAt: iso(session.issuedAt),
      lastConnectedAt: session.lastConnectedAt ? iso(session.lastConnectedAt) : null,
      connected: session.connected,
      current: session.current,
      ...(session.subject === "cloud-connect" ? { cloudConnect: true } : {}),
    })),
    connectDevices: (snapshot.connectDevices ?? []).map((device) => ({
      proofKeyThumbprint: device.proofKeyThumbprint,
      verificationCode: device.verificationCode,
      client: describeConnectClient(device.client),
      name: device.client?.label ?? device.client?.os ?? device.client?.browser ?? null,
      approvedAt: iso(device.approvedAt),
    })),
  };
}

type AuthAccessEvent =
  | { readonly type: "snapshot"; readonly payload: AuthAccessSnapshot }
  | { readonly type: string };

function projectDevices(state: DeviceServiceState): AgentsDeviceState {
  return {
    hostStatus: state.hostStatus,
    hostStatusDetail: state.hostStatusDetail ?? null,
    agentAccessEnabled: state.agentAccessEnabled,
    supportsToolUpdate: state.supportsToolUpdate === true,
    supportsToolInspection: state.supportsToolInspection === true,
    hosts: state.hosts.map((host) => ({
      id: host.id,
      kind: host.kind,
      label: host.label,
      status: state.hostStatuses[host.id]?.status ?? state.hostStatus,
      detail: state.hostStatuses[host.id]?.detail ?? host.toolInspectionError ?? null,
      platforms: host.platforms.map((platform) => platform.platform),
      hub: host.tools?.hub ?? null,
      agent: host.tools?.agent ?? null,
    })),
    deviceCount: state.devices.length,
    sessionCount: state.sessions.length,
  };
}

function projectSourceControl(result: SourceControlDiscoveryResult): AgentsSourceControl {
  const shared = (
    item: Pick<
      SourceControlDiscoveryResult["versionControlSystems" | "sourceControlProviders"][number],
      "kind" | "label" | "executable" | "status" | "version" | "installHint"
    >,
  ) => ({
    kind: item.kind,
    // apps/web's sourceControlProviderName: Bitbucket's two products named apart.
    label: sourceControlProviderName(item.kind, item.label),
    executable: item.executable ?? null,
    status: item.status,
    version: Option.getOrNull(item.version),
    installHint: item.installHint,
  });
  return {
    versionControlSystems: result.versionControlSystems.map((item): AgentsSourceControlItem => ({
      ...shared(item),
      isProvider: false,
      implemented: item.implemented,
      authStatus: null,
      account: null,
      authDetail: Option.getOrNull(item.detail),
    })),
    sourceControlProviders: result.sourceControlProviders.map((item): AgentsSourceControlItem => ({
      ...shared(item),
      isProvider: true,
      implemented: true,
      authStatus: item.auth.status,
      account: Option.getOrNull(item.auth.account),
      authDetail: Option.getOrNull(item.auth.detail),
      ...(item.auth.accounts === undefined ? {} : { accounts: item.auth.accounts }),
      ...(item.appSignIn === undefined ? {} : { appSignIn: item.appSignIn }),
    })),
  };
}

function brandPatch(patch: AgentsSettingsPatch): typeof ClientServerSettingsPatch.Type {
  const secretProviders = patch.secretProviders
    ? Record.map(patch.secretProviders, (provider) =>
        provider === null
          ? null
          : {
              kind: "one_password" as const,
              label: provider.label,
              config: { account: provider.account },
            },
      )
    : undefined;
  return {
    ...(patch.enableAgentBrowserAccess === undefined
      ? {}
      : { enableAgentBrowserAccess: patch.enableAgentBrowserAccess }),
    ...(patch.enableDeviceSupport === undefined
      ? {}
      : { enableDeviceSupport: patch.enableDeviceSupport }),
    ...(patch.enableAgentDeviceAccess === undefined
      ? {}
      : { enableAgentDeviceAccess: patch.enableAgentDeviceAccess }),
    ...(patch.offeredSourceControlProviders === undefined
      ? {}
      : { offeredSourceControlProviders: patch.offeredSourceControlProviders }),
    ...(secretProviders === undefined ? {} : { secretProviders }),
    ...(patch.setModelsHidden === undefined
      ? {}
      : {
          setModelsHidden: patch.setModelsHidden.map((entry) => ({
            provider: entry.instanceId,
            model: entry.model,
            hidden: entry.hidden,
          })),
        }),
  } as typeof ClientServerSettingsPatch.Type;
}

const make = Effect.gen(function* () {
  const providers = yield* AgentsProvidersApi.make;
  const rpc = yield* T3Rpc.T3Rpc;
  const getClient = rpc.client.pipe(
    Effect.mapError((cause) => new AgentsConnectionError({ source: "rpc", cause })),
  );
  const http = rpc.http;

  const serverConfig = makeAgentsServerConfig((yield* ServerConfig.ServerConfig).config);
  const environment = Effect.map(serverConfig.current, projectAgentsEnvironment);

  const updateSettings = Effect.fn("SettingsAgentsApi.updateSettings")(function* (
    patch: AgentsSettingsPatch,
  ) {
    const client = yield* getClient;
    yield* serverConfig.saved(
      client[WS_METHODS.serverUpdateSettings]({
        patch: brandPatch(patch),
        ...sparseSettingsReply,
      }).pipe(
        Effect.mapError(
          (cause) => new SettingsAgentsRequestError({ operation: "updateSettings", cause }),
        ),
      ),
    );
  });

  const mutateProviderInstance = Effect.fn("SettingsAgentsApi.mutateProviderInstance")(function* (
    mutation: ProviderInstanceMutation,
    patch: typeof ClientServerSettingsPatch.Type = {},
  ) {
    const client = yield* getClient;
    yield* serverConfig.saved(
      client[WS_METHODS.serverUpdateSettings]({
        patch,
        providerInstanceMutation: mutation,
        ...sparseSettingsReply,
      }).pipe(
        Effect.mapError(
          (cause) => new SettingsAgentsRequestError({ operation: "mutateProviderInstance", cause }),
        ),
        Effect.tap((settings) =>
          mutation.operation === "upsert" &&
          providerInstanceFieldsDropped(
            mutation.instance,
            settings.providerInstances?.[mutation.instanceId],
          )
            ? Effect.fail(
                new AgentsProviderSettingUnsupportedError({ instanceId: mutation.instanceId }),
              )
            : Effect.void,
        ),
      ),
    );
  });

  const refreshProviders = Effect.fn("SettingsAgentsApi.refreshProviders")(function* (
    instanceId: ProviderInstanceId | null,
    options?: { readonly reloadSecrets?: boolean },
  ) {
    const client = yield* getClient;
    yield* client[WS_METHODS.serverRefreshProviders]({
      ...(instanceId === null ? {} : { instanceId }),
      refreshModels: true,
      ...(options?.reloadSecrets === true ? { reloadSecrets: true } : {}),
      omitProviders: true,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new SettingsAgentsRequestError({
            operation: "refreshProviders",
            ...(instanceId === null ? {} : { instanceId }),
            cause,
          }),
      ),
    );
  });

  const updateProvider = Effect.fn("SettingsAgentsApi.updateProvider")(function* (input: {
    readonly driver: string;
    readonly instanceId: ProviderInstanceId;
    readonly targetVersion?: string | undefined;
  }) {
    const client = yield* getClient;
    const targetVersion = input.targetVersion?.trim();
    yield* client[WS_METHODS.serverUpdateProvider]({
      provider: ProviderDriverKind.make(input.driver),
      instanceId: input.instanceId,
      ...(targetVersion ? { targetVersion } : {}),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new SettingsAgentsRequestError({
            operation: "updateProvider",
            instanceId: input.instanceId,
            cause,
          }),
      ),
    );
  });

  const providerAuthState = Effect.fn("SettingsAgentsApi.providerAuthState")(function* (
    instanceId: ProviderInstanceId,
  ) {
    const client = yield* getClient;
    const first = yield* client[WS_METHODS.providerAuthSubscribe]({
      instanceId,
    }).pipe(
      Stream.runHead,
      Effect.mapError(
        (cause) =>
          new SettingsAgentsRequestError({ operation: "providerAuthState", instanceId, cause }),
      ),
    );
    return Option.match(first, {
      onNone: (): AgentsAuthState => ({
        instanceId,
        phase: "idle",
        flowId: null,
        url: null,
        userCode: null,
        consentInteractionId: null,
        message: null,
      }),
      onSome: AgentsProvidersApi.projectAuthState,
    });
  });

  const startProviderAuth = Effect.fn("SettingsAgentsApi.startProviderAuth")(function* (
    instanceId: ProviderInstanceId,
  ) {
    const client = yield* getClient;
    const state = yield* client[WS_METHODS.providerAuthStart]({
      instanceId,
      callbackMode: yield* providers.authCallbackMode,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new SettingsAgentsRequestError({ operation: "startProviderAuth", instanceId, cause }),
      ),
    );
    return AgentsProvidersApi.projectAuthState(state);
  });

  const acceptProviderAuthBrowser = Effect.fn("SettingsAgentsApi.acceptProviderAuthBrowser")(
    function* (input: {
      readonly instanceId: ProviderInstanceId;
      readonly flowId: string;
      readonly interactionId: string;
    }) {
      const client = yield* getClient;
      const state = yield* client[WS_METHODS.providerAuthRespond]({
        instanceId: input.instanceId,
        flowId: input.flowId,
        interactionId: input.interactionId,
        response: { type: "browser", action: "accept" },
      }).pipe(
        Effect.mapError(
          (cause) =>
            new SettingsAgentsRequestError({
              operation: "acceptProviderAuthBrowser",
              instanceId: input.instanceId,
              cause,
            }),
        ),
      );
      return AgentsProvidersApi.projectAuthState(state);
    },
  );

  const cancelProviderAuth = Effect.fn("SettingsAgentsApi.cancelProviderAuth")(function* (input: {
    readonly instanceId: ProviderInstanceId;
    readonly flowId: string;
  }) {
    const client = yield* getClient;
    const state = yield* client[WS_METHODS.providerAuthCancel]({
      instanceId: input.instanceId,
      flowId: input.flowId,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new SettingsAgentsRequestError({
            operation: "cancelProviderAuth",
            instanceId: input.instanceId,
            cause,
          }),
      ),
    );
    return AgentsProvidersApi.projectAuthState(state);
  });

  const logoutProvider = Effect.fn("SettingsAgentsApi.logoutProvider")(function* (
    instanceId: ProviderInstanceId,
  ) {
    const client = yield* getClient;
    const state = yield* client[WS_METHODS.providerAuthLogout]({
      instanceId,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new SettingsAgentsRequestError({ operation: "logoutProvider", instanceId, cause }),
      ),
    );
    return AgentsProvidersApi.projectAuthState(state);
  });

  const accessSnapshot = Effect.gen(function* () {
    const client = yield* getClient;
    const snapshot = yield* client[WS_METHODS.subscribeAuthAccess]({}).pipe(
      Stream.filter((event: AuthAccessEvent) => event.type === "snapshot"),
      Stream.runHead,
      Effect.mapError((cause) => new SettingsAgentsRequestError({ operation: "access", cause })),
    );
    return Option.match(snapshot, {
      onNone: () => null,
      onSome: (event) => (event as { readonly payload: AuthAccessSnapshot }).payload,
    });
  });

  const access = Effect.map(accessSnapshot, (snapshot) =>
    snapshot === null
      ? ({
          pairingLinks: [],
          clientSessions: [],
          connectDevices: [],
          lists: null,
        } satisfies AgentsAccess)
      : projectAccess(snapshot),
  );

  const postJson = (url: string, body: unknown) =>
    http.execute(HttpClientRequest.post(url).pipe(HttpClientRequest.bodyJsonUnsafe(body)));

  const createPairingLink = Effect.fn("SettingsAgentsApi.createPairingLink")(function* (input: {
    readonly label: string | null;
    readonly scopes: ReadonlyArray<AuthGrantScope>;
  }) {
    const created = yield* postJson("/api/auth/pairing-token", {
      ...(input.label ? { label: input.label } : {}),
      scopes: input.scopes,
    }).pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(AuthPairingCredentialResult)),
      Effect.mapError(
        (cause) => new SettingsAgentsRequestError({ operation: "createPairingLink", cause }),
      ),
    );
    return { id: created.id, credential: created.credential, expiresAt: iso(created.expiresAt) };
  });

  const revoke = (url: string, body: unknown, operation: SettingsAgentsRequestError["operation"]) =>
    postJson(url, body).pipe(
      Effect.mapError((cause) => new SettingsAgentsRequestError({ operation, cause })),
      Effect.asVoid,
    );

  const checkSecretSource = Effect.fn("SettingsAgentsApi.checkSecretSource")(function* (
    source: SecretReference,
  ) {
    const client = yield* getClient;
    return yield* client[WS_METHODS.serverCheckSecretSource]({ source }).pipe(
      Effect.mapError(
        (cause) => new SettingsAgentsRequestError({ operation: "checkSecretSource", cause }),
      ),
    );
  });

  const mintMcpCode = Effect.fn("SettingsAgentsApi.mintMcpCode")(function* (
    access: AuthMcpClientAccess,
  ) {
    const created = yield* postJson("/api/auth/pairing-token", {
      access,
      scopes: mcpClientScopes(access),
    }).pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(AuthPairingCredentialResult)),
      Effect.mapError(
        (cause) => new SettingsAgentsRequestError({ operation: "mintMcpCode", cause }),
      ),
    );
    return { credential: created.credential, expiresAt: iso(created.expiresAt) };
  });

  const peerLinkSummaries = Effect.gen(function* () {
    const client = yield* getClient;
    const result = yield* client[WS_METHODS.peerLinksList]({}).pipe(
      Effect.mapError((cause) => new SettingsAgentsRequestError({ operation: "peerLinks", cause })),
    );
    return result.links;
  });

  const peerLinks = Effect.gen(function* () {
    const links = yield* peerLinkSummaries;
    return links.map((link): AgentsPeerLink => ({
      environmentId: link.environmentId,
      label: link.label,
      urls: link.urls,
      access: link.access,
      status: link.status,
      linkedAt: iso(link.linkedAt),
      expiresAt: iso(link.expiresAt),
      lastError: link.lastError,
    }));
  });

  const unlinkPeer = Effect.fn("SettingsAgentsApi.unlinkPeer")(function* (
    environmentId: EnvironmentId,
  ) {
    const client = yield* getClient;
    yield* client[WS_METHODS.peerLinksUnlink]({
      environmentId,
    }).pipe(
      Effect.mapError(
        (cause) => new SettingsAgentsRequestError({ operation: "unlinkPeer", cause }),
      ),
    );
  });

  const linkPeer = Effect.fn("SettingsAgentsApi.linkPeer")(function* (input: {
    readonly url: string;
    readonly pairingCode: string;
    readonly access: AuthMcpClientAccess;
    readonly alternateUrls?: ReadonlyArray<string>;
    readonly expectedEnvironmentId?: EnvironmentId;
    readonly expectedLabel?: string;
  }) {
    const client = yield* getClient;
    yield* client[WS_METHODS.peerLinksLink](input).pipe(
      Effect.mapError((cause) => new SettingsAgentsRequestError({ operation: "linkPeer", cause })),
    );
  });

  const listDevices = Effect.fn("SettingsAgentsApi.listDevices")(function* (input: {
    readonly inspectOnly?: boolean;
    readonly updateTool?: "hub" | "agent";
  }) {
    const client = yield* getClient;
    return yield* client[WS_METHODS.deviceList](input).pipe(
      Effect.mapError(
        (cause) => new SettingsAgentsRequestError({ operation: "listDevices", cause }),
      ),
    );
  });

  const configureDevices = Effect.fn("SettingsAgentsApi.configureDevices")(function* (
    input: AgentsDeviceConfigure,
  ) {
    const client = yield* getClient;
    yield* client[WS_METHODS.deviceConfigure]({
      ...input,
      ...(input.enabled ? { onboardingCompleted: true } : {}),
    }).pipe(
      Effect.mapError(
        (cause) => new SettingsAgentsRequestError({ operation: "configureDevices", cause }),
      ),
    );
    // The server saves the switches as settings and streams them apart from this reply.
    yield* serverConfig.settled(
      (settings) =>
        (input.enabled === undefined || settings.enableDeviceSupport === input.enabled) &&
        (input.agentAccessEnabled === undefined ||
          settings.enableAgentDeviceAccess === input.agentAccessEnabled),
    );
  });

  const sourceControl = Effect.gen(function* () {
    const client = yield* getClient;
    const result = yield* client[WS_METHODS.serverDiscoverSourceControl]({}).pipe(
      Effect.mapError(
        (cause) => new SettingsAgentsRequestError({ operation: "sourceControl", cause }),
      ),
    );
    return projectSourceControl(result);
  });

  return {
    environment,
    updateSettings,
    mutateProviderInstance,
    refreshProviders,
    updateProvider,
    providerAuthState,
    startProviderAuth,
    acceptProviderAuthBrowser,
    cancelProviderAuth,
    logoutProvider,
    access,
    accessSnapshot,
    createPairingLink,
    revokePairingLink: (id) =>
      revoke("/api/auth/pairing-links/revoke", { id }, "revokePairingLink"),
    revokeClientSession: (sessionId) =>
      revoke("/api/auth/clients/revoke", { sessionId }, "revokeClientSession"),
    revokeOtherClientSessions: postJson("/api/auth/clients/revoke-others", {}).pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(AuthOtherClientSessionsRevokeResult)),
      Effect.map((result) => result.revokedCount),
      Effect.mapError(
        (cause) =>
          new SettingsAgentsRequestError({ operation: "revokeOtherClientSessions", cause }),
      ),
    ),
    approveConnectDevice: (pairingLinkId) =>
      revoke("/api/auth/connect-devices/approve", { pairingLinkId }, "approveConnectDevice"),
    revokeConnectDevice: (proofKeyThumbprint) =>
      revoke("/api/auth/connect-devices/revoke", { proofKeyThumbprint }, "revokeConnectDevice"),
    peerLinks,
    peerLinkSummaries,
    unlinkPeer,
    linkPeer,
    devices: Effect.map(listDevices({}), projectDevices),
    configureDevices,
    inspectDeviceTools: Effect.asVoid(listDevices({ inspectOnly: true })),
    updateDeviceTool: (tool) => Effect.asVoid(listDevices({ updateTool: tool })),
    sourceControl,
    mintMcpCode,
    checkSecretSource,
    ...(yield* AgentsDevicesApi.make),
    ...(yield* AgentsSourceControlApi.make),
    ...(yield* AgentsMcpToolsApi.make),
    ...providers,
  } satisfies SettingsAgentsApi["Service"];
});

export const layer = Layer.effect(SettingsAgentsApi, make);
