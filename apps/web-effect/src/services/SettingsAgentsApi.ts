import {
  AuthOtherClientSessionsRevokeResult,
  AuthPairingCredentialResult,
  AuthSessionId,
  EnvironmentId,
  mcpClientScopes,
  ProviderDriverKind,
  ClientServerSettingsPatch,
  ProviderInstanceId,
  WS_METHODS,
  type AuthAccessSnapshot,
  type AuthClientMetadata,
  type AuthGrantScope,
  type AuthMcpClientAccess,
  type DeviceServiceState,
  type ProviderInstanceMutation,
  type ServerConfig as ServerConfigValue,
  type ServerProvider,
  type SourceControlDiscoveryResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClientRequest, HttpClientResponse } from "effect/http";

import {
  agentsErrorText,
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
} from "../components/settings/AgentsModel.ts";
import * as AgentsDevicesApi from "../components/settings/AgentsDevicesApi.ts";
import * as AgentsProvidersApi from "../components/settings/AgentsProvidersApi.ts";
import * as AgentsSourceControlApi from "../components/settings/AgentsSourceControlApi.ts";
import { secretProviderUses } from "../components/settings/AgentsSecretUses.ts";
import {
  AgentsConnectionError,
  agentsConnectionErrorText,
  makeAgentsServerConfig,
  type AgentsSettingsUnavailableError,
} from "../components/settings/AgentsServerConfig.ts";
import * as ServerConfig from "./ServerConfig.ts";
import * as T3Rpc from "./T3Rpc.ts";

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

/** Every failure a SettingsAgentsApi operation reports. */
export type SettingsAgentsError =
  | SettingsAgentsRequestError
  | AgentsDevicesApi.AgentsDevicesRequestError
  | AgentsDevicesApi.AgentsClipboardError
  | AgentsProvidersApi.AgentsProvidersRequestError
  | AgentsSourceControlApi.AgentsSourceControlRequestError
  | AgentsConnectionError
  | AgentsSettingsUnavailableError;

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
    case "AgentsClipboardError":
      return error.message;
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
    AgentsProvidersApi.AgentsProvidersApi & {
      readonly environment: Effect.Effect<
        AgentsEnvironment,
        AgentsConnectionError | AgentsSettingsUnavailableError
      >;
      readonly updateSettings: (patch: AgentsSettingsPatch) => Effect.Effect<void, RequestError>;
      readonly mutateProviderInstance: (
        mutation: ProviderInstanceMutation,
      ) => Effect.Effect<void, RequestError>;
      readonly refreshProviders: (
        instanceId: ProviderInstanceId | null,
      ) => Effect.Effect<void, RequestError>;
      readonly updateProvider: (input: {
        readonly driver: string;
        readonly instanceId: ProviderInstanceId;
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
    authStatus: provider.auth.status,
    authType: provider.auth.type ?? null,
    authLabel: provider.auth.label ?? null,
    authEmail: provider.auth.email ?? null,
    canLogout: provider.auth.canLogout === true,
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
    platform: `${config.environment.platform.os}`,
    cwd: config.cwd,
    providers: config.providers.map(projectLiveProvider),
    providerInstances: settings.providerInstances,
    hiddenModels: Record.map(
      settings.providerModelPreferences ?? {},
      (preferences) => preferences.hiddenModels,
    ),
    secretProviderSettings: config.secretProviderSettings === true,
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
      deviceInfo: [
        session.client.deviceType !== "unknown"
          ? `${session.client.deviceType[0]?.toUpperCase() ?? ""}${session.client.deviceType.slice(1)}`
          : null,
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
  const shared = (item: SourceControlDiscoveryResult["versionControlSystems"][number]) => ({
    kind: item.kind,
    label: item.label,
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
      kind: item.kind,
      label: item.label,
      executable: item.executable ?? null,
      status: item.status,
      version: Option.getOrNull(item.version),
      installHint: item.installHint,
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
      client[WS_METHODS.serverUpdateSettings]({ patch: brandPatch(patch) }).pipe(
        Effect.mapError(
          (cause) => new SettingsAgentsRequestError({ operation: "updateSettings", cause }),
        ),
      ),
    );
  });

  const mutateProviderInstance = Effect.fn("SettingsAgentsApi.mutateProviderInstance")(function* (
    mutation: ProviderInstanceMutation,
  ) {
    const client = yield* getClient;
    yield* serverConfig.saved(
      client[WS_METHODS.serverUpdateSettings]({
        patch: {},
        providerInstanceMutation: mutation,
      }).pipe(
        Effect.mapError(
          (cause) => new SettingsAgentsRequestError({ operation: "mutateProviderInstance", cause }),
        ),
      ),
    );
  });

  const refreshProviders = Effect.fn("SettingsAgentsApi.refreshProviders")(function* (
    instanceId: ProviderInstanceId | null,
  ) {
    const client = yield* getClient;
    yield* client[WS_METHODS.serverRefreshProviders]({
      ...(instanceId === null ? {} : { instanceId }),
      refreshModels: true,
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
  }) {
    const client = yield* getClient;
    yield* client[WS_METHODS.serverUpdateProvider]({
      provider: ProviderDriverKind.make(input.driver),
      instanceId: input.instanceId,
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
      callbackMode: "server",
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

  const access = Effect.gen(function* () {
    const client = yield* getClient;
    const snapshot = yield* client[WS_METHODS.subscribeAuthAccess]({}).pipe(
      Stream.filter((event: AuthAccessEvent) => event.type === "snapshot"),
      Stream.runHead,
      Effect.mapError((cause) => new SettingsAgentsRequestError({ operation: "access", cause })),
    );
    return Option.match(snapshot, {
      onNone: (): AgentsAccess => ({ pairingLinks: [], clientSessions: [], connectDevices: [] }),
      onSome: (event) => projectAccess((event as { readonly payload: AuthAccessSnapshot }).payload),
    });
  });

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

  const peerLinks = Effect.gen(function* () {
    const client = yield* getClient;
    const result = yield* client[WS_METHODS.peerLinksList]({}).pipe(
      Effect.mapError((cause) => new SettingsAgentsRequestError({ operation: "peerLinks", cause })),
    );
    return result.links.map((link): AgentsPeerLink => ({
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
    unlinkPeer,
    linkPeer,
    devices: Effect.map(listDevices({}), projectDevices),
    configureDevices,
    inspectDeviceTools: Effect.asVoid(listDevices({ inspectOnly: true })),
    updateDeviceTool: (tool) => Effect.asVoid(listDevices({ updateTool: tool })),
    sourceControl,
    mintMcpCode,
    ...(yield* AgentsDevicesApi.make),
    ...(yield* AgentsSourceControlApi.make),
    ...(yield* AgentsProvidersApi.make),
  } satisfies SettingsAgentsApi["Service"];
});

export const layer = Layer.effect(SettingsAgentsApi, make);

const MEMORY_NOW = "2026-01-01T00:00:00.000Z";

const memoryProvider = (
  instanceId: ProviderInstanceId,
  driver: string,
  overrides: Partial<AgentsLiveProvider> = {},
): AgentsLiveProvider => ({
  instanceId,
  driver,
  displayName: null,
  status: "ready",
  enabled: true,
  installed: true,
  version: "1.0.0",
  message: null,
  checkedAt: MEMORY_NOW,
  authStatus: "authenticated",
  authType: null,
  authLabel: null,
  authEmail: null,
  canLogout: false,
  canAuthenticate: true,
  documentationUrl: null,
  models: [],
  skills: [],
  slashCommandCount: 0,
  versionAdvisory: null,
  compatibilityStatus: null,
  compatibilityMessage: null,
  updateStatus: null,
  updateMessage: null,
  ...overrides,
});

export const defaultAgentsMemoryEnvironment: AgentsEnvironment = {
  environmentId: EnvironmentId.make("env-memory"),
  // oxlint-disable-next-line t3code/no-untranslated-copy -- memory-layer test fixture, never shown in the app
  environmentLabel: "Memory server",
  serverVersion: "0.0.0-memory",
  platform: "darwin",
  cwd: "/repo",
  providers: [
    memoryProvider(ProviderInstanceId.make("codex"), "codex", {
      version: "0.50.0",
      // oxlint-disable-next-line t3code/no-untranslated-copy -- memory-layer test fixture, never shown in the app
      authLabel: "ChatGPT Pro",
      authEmail: "dev@example.com",
      canLogout: true,
      models: [
        { slug: "gpt-5", name: "GPT-5", isCustom: false },
        { slug: "gpt-5-mini", name: "GPT-5 mini", isCustom: false },
      ],
      // oxlint-disable-next-line t3code/no-untranslated-copy -- memory-layer test fixture, never shown in the app
      skills: [{ name: "review", description: "Review a diff", enabled: true }],
      versionAdvisory: {
        status: "behind_latest",
        currentVersion: "0.50.0",
        latestVersion: "0.51.0",
        updateCommand: "npm i -g @openai/codex",
        canUpdate: true,
        message: null,
      },
    }),
    memoryProvider(ProviderInstanceId.make("claudeAgent"), "claudeAgent", {
      version: "2.1.0",
      authStatus: "unauthenticated",
      status: "warning",
      models: [{ slug: "claude-sonnet", name: "Claude Sonnet", isCustom: false }],
    }),
  ],
  providerInstances: {},
  hiddenModels: {},
  secretProviderSettings: true,
  secretProviders: [],
  enableAgentBrowserAccess: true,
  enableDeviceSupport: false,
  enableAgentDeviceAccess: false,
  projectSettingsOverrides: {},
  offeredSourceControlProviders: {},
};

export interface SettingsAgentsMemoryOptions {
  readonly environment?: AgentsEnvironment;
  readonly access?: AgentsAccess;
  readonly peerLinks?: ReadonlyArray<AgentsPeerLink>;
  readonly sourceControl?: AgentsSourceControl;
}

const defaultMemoryAccess: AgentsAccess = {
  pairingLinks: [],
  clientSessions: [
    {
      sessionId: AuthSessionId.make("session-current"),
      // oxlint-disable-next-line t3code/no-untranslated-copy -- memory-layer test fixture, never shown in the app
      label: "Chrome on macOS",
      detail: "127.0.0.1",
      method: "browser-session-cookie",
      scopes: ["orchestration:read", "orchestration:operate"],
      issuedAt: MEMORY_NOW,
      lastConnectedAt: MEMORY_NOW,
      connected: true,
      current: true,
    },
    {
      sessionId: AuthSessionId.make("session-ipad"),
      // oxlint-disable-next-line t3code/no-untranslated-copy -- memory-layer test fixture, never shown in the app
      label: "Living room iPad",
      detail: null,
      method: "bearer-access-token",
      scopes: ["orchestration:read"],
      issuedAt: MEMORY_NOW,
      lastConnectedAt: null,
      connected: false,
      current: false,
    },
  ],
  connectDevices: [],
};

const defaultMemorySourceControl: AgentsSourceControl = {
  versionControlSystems: [
    {
      kind: "git",
      // oxlint-disable-next-line t3code/no-untranslated-copy -- memory-layer test fixture, never shown in the app
      label: "Git",
      isProvider: false,
      implemented: true,
      executable: "git",
      status: "available",
      version: "2.47.0",
      // oxlint-disable-next-line t3code/no-untranslated-copy -- memory-layer test fixture, never shown in the app
      installHint: "Install Git",
      authStatus: null,
      account: null,
      authDetail: null,
    },
  ],
  sourceControlProviders: [
    {
      kind: "github",
      label: "GitHub",
      isProvider: true,
      implemented: true,
      executable: "gh",
      status: "available",
      version: "2.60.0",
      // oxlint-disable-next-line t3code/no-untranslated-copy -- memory-layer test fixture, never shown in the app
      installHint: "Install the GitHub CLI",
      authStatus: "authenticated",
      account: "octocat",
      authDetail: null,
    },
  ],
};

const instanceEnabled = (
  environment: AgentsEnvironment,
  instanceId: ProviderInstanceId,
  fallback: boolean,
): boolean => environment.providerInstances[instanceId]?.enabled ?? fallback;

export const makeMemory = (options: SettingsAgentsMemoryOptions = {}) =>
  Layer.effect(
    SettingsAgentsApi,
    Effect.gen(function* () {
      const environmentRef = yield* Ref.make(options.environment ?? defaultAgentsMemoryEnvironment);
      const accessRef = yield* Ref.make(options.access ?? defaultMemoryAccess);
      const peerLinksRef = yield* Ref.make(options.peerLinks ?? []);
      const devicesRef = yield* Ref.make<AgentsDeviceState>({
        hostStatus: "disabled",
        hostStatusDetail: null,
        agentAccessEnabled: false,
        supportsToolUpdate: false,
        supportsToolInspection: true,
        hosts: [],
        deviceCount: 0,
        sessionCount: 0,
      });
      const counter = yield* Ref.make(0);
      const nextId = (prefix: string) =>
        Ref.updateAndGet(counter, (n) => n + 1).pipe(Effect.map((n) => `${prefix}-${n}`));

      const idleAuth = (instanceId: ProviderInstanceId): AgentsAuthState => ({
        instanceId,
        phase: "idle",
        flowId: null,
        url: null,
        userCode: null,
        consentInteractionId: null,
        message: null,
      });

      const reflectProviders = (environment: AgentsEnvironment): AgentsEnvironment => ({
        ...environment,
        providers: environment.providers.map((provider) => {
          const enabled = instanceEnabled(environment, provider.instanceId, provider.enabled);
          const explicit = environment.providerInstances[provider.instanceId];
          return {
            ...provider,
            enabled,
            status: enabled
              ? provider.status === "disabled"
                ? "ready"
                : provider.status
              : "disabled",
            displayName: explicit?.displayName ?? provider.displayName,
          };
        }),
      });

      return {
        environment: Ref.get(environmentRef).pipe(Effect.map(reflectProviders)),
        updateSettings: (patch) =>
          Ref.update(environmentRef, (environment) => {
            const secretProviders = patch.secretProviders
              ? [
                  ...environment.secretProviders.filter(
                    (provider) => !(provider.id in patch.secretProviders!),
                  ),
                  ...Record.collect(patch.secretProviders, (id, provider) =>
                    provider === null
                      ? []
                      : [
                          {
                            id,
                            kind: "one_password",
                            label: provider.label,
                            account: provider.account,
                            uses: [],
                          },
                        ],
                  ).flat(),
                ]
              : environment.secretProviders;
            const hiddenModels = { ...environment.hiddenModels };
            for (const entry of patch.setModelsHidden ?? []) {
              const current = hiddenModels[entry.instanceId] ?? [];
              hiddenModels[entry.instanceId] = entry.hidden
                ? [...current.filter((model) => model !== entry.model), entry.model]
                : current.filter((model) => model !== entry.model);
            }
            return {
              ...environment,
              secretProviders,
              hiddenModels,
              enableAgentBrowserAccess:
                patch.enableAgentBrowserAccess ?? environment.enableAgentBrowserAccess,
              enableDeviceSupport: patch.enableDeviceSupport ?? environment.enableDeviceSupport,
              enableAgentDeviceAccess:
                patch.enableAgentDeviceAccess ?? environment.enableAgentDeviceAccess,
              offeredSourceControlProviders: {
                ...environment.offeredSourceControlProviders,
                ...patch.offeredSourceControlProviders,
              },
            };
          }),
        mutateProviderInstance: (mutation) =>
          Ref.update(environmentRef, (environment) => {
            const providerInstances = { ...environment.providerInstances };
            if (mutation.operation === "remove") {
              delete providerInstances[mutation.instanceId];
              const removable = !environment.providers.some(
                (provider) =>
                  provider.instanceId === mutation.instanceId &&
                  provider.instanceId === provider.driver,
              );
              return {
                ...environment,
                providerInstances,
                providers: removable
                  ? environment.providers.filter(
                      (provider) => provider.instanceId !== mutation.instanceId,
                    )
                  : environment.providers,
              };
            }
            providerInstances[mutation.instanceId] = mutation.instance;
            const known = environment.providers.some(
              (provider) => provider.instanceId === mutation.instanceId,
            );
            return {
              ...environment,
              providerInstances,
              providers: known
                ? environment.providers
                : [
                    ...environment.providers,
                    memoryProvider(mutation.instanceId, mutation.instance.driver, {
                      displayName: mutation.instance.displayName ?? null,
                    }),
                  ],
            };
          }),
        refreshProviders: () => Effect.void,
        updateProvider: ({ instanceId }) =>
          Ref.update(environmentRef, (environment) => ({
            ...environment,
            providers: environment.providers.map((provider) =>
              provider.instanceId === instanceId && provider.versionAdvisory
                ? {
                    ...provider,
                    version: provider.versionAdvisory.latestVersion,
                    versionAdvisory: { ...provider.versionAdvisory, status: "current" },
                    updateStatus: "succeeded",
                  }
                : provider,
            ),
          })),
        providerAuthState: (instanceId) => Effect.succeed(idleAuth(instanceId)),
        startProviderAuth: (instanceId) =>
          Effect.succeed({
            ...idleAuth(instanceId),
            phase: "waiting",
            flowId: "flow-1",
            url: "https://example.com/sign-in",
          }),
        acceptProviderAuthBrowser: ({ instanceId }) =>
          Effect.succeed({
            ...idleAuth(instanceId),
            phase: "waiting",
            flowId: "flow-1",
            url: "https://example.com/sign-in",
          }),
        cancelProviderAuth: ({ instanceId }) =>
          Effect.succeed({ ...idleAuth(instanceId), phase: "cancelled" }),
        logoutProvider: (instanceId) =>
          Ref.update(environmentRef, (environment) => ({
            ...environment,
            providers: environment.providers.map((provider) =>
              provider.instanceId === instanceId
                ? { ...provider, authStatus: "unauthenticated", authEmail: null, authLabel: null }
                : provider,
            ),
          })).pipe(Effect.as(idleAuth(instanceId))),
        access: Ref.get(accessRef),
        createPairingLink: Effect.fn("SettingsAgentsApiMemory.createPairingLink")(function* ({
          label,
          scopes,
        }) {
          const id = yield* nextId("pairing");
          yield* Ref.update(accessRef, (access) => ({
            ...access,
            pairingLinks: [
              ...access.pairingLinks,
              { id, label, scopes, createdAt: MEMORY_NOW, expiresAt: "2026-01-01T00:15:00.000Z" },
            ],
          }));
          return { id, credential: `code-${id}`, expiresAt: "2026-01-01T00:15:00.000Z" };
        }),
        revokePairingLink: (id) =>
          Ref.update(accessRef, (access) => ({
            ...access,
            pairingLinks: access.pairingLinks.filter((link) => link.id !== id),
          })),
        revokeClientSession: (sessionId) =>
          Ref.update(accessRef, (access) => ({
            ...access,
            clientSessions: access.clientSessions.filter(
              (session) => session.sessionId !== sessionId,
            ),
          })),
        revokeOtherClientSessions: Ref.modify(accessRef, (access) => {
          const kept = access.clientSessions.filter((session) => session.current);
          return [
            access.clientSessions.length - kept.length,
            { ...access, clientSessions: kept },
          ] as const;
        }),
        approveConnectDevice: (pairingLinkId) =>
          Ref.update(accessRef, (access) => ({
            ...access,
            pairingLinks: access.pairingLinks.filter((link) => link.id !== pairingLinkId),
          })),
        revokeConnectDevice: (proofKeyThumbprint) =>
          Ref.update(accessRef, (access) => ({
            ...access,
            connectDevices: access.connectDevices.filter(
              (device) => device.proofKeyThumbprint !== proofKeyThumbprint,
            ),
          })),
        peerLinks: Ref.get(peerLinksRef),
        unlinkPeer: (environmentId) =>
          Ref.update(peerLinksRef, (links) =>
            links.filter((link) => link.environmentId !== environmentId),
          ),
        linkPeer: Effect.fn("SettingsAgentsApiMemory.linkPeer")(function* ({ url, access }) {
          // The memory server mints the linked environment's id.
          const id = EnvironmentId.make(yield* nextId("env-linked"));
          yield* Ref.update(peerLinksRef, (links) => [
            ...links,
            {
              environmentId: id,
              label: url.replace(/^https?:\/\//, ""),
              urls: [url],
              access,
              status: "reachable",
              linkedAt: MEMORY_NOW,
              expiresAt: "2026-02-01T00:00:00.000Z",
              lastError: null,
            },
          ]);
        }),
        devices: Ref.get(devicesRef),
        configureDevices: Effect.fn("SettingsAgentsApiMemory.configureDevices")(function* (input) {
          yield* Ref.update(devicesRef, (state) => ({
            ...state,
            hostStatus:
              input.enabled === undefined ? state.hostStatus : input.enabled ? "ready" : "disabled",
            agentAccessEnabled: input.agentAccessEnabled ?? state.agentAccessEnabled,
          }));
          yield* Ref.update(environmentRef, (environment) => ({
            ...environment,
            enableDeviceSupport: input.enabled ?? environment.enableDeviceSupport,
            enableAgentDeviceAccess:
              input.agentAccessEnabled ?? environment.enableAgentDeviceAccess,
          }));
        }),
        inspectDeviceTools: Effect.void,
        updateDeviceTool: () => Effect.void,
        sourceControl: Effect.succeed(options.sourceControl ?? defaultMemorySourceControl),
        // Live for five minutes from now, as the server's codes are, so the countdown runs.
        mintMcpCode: () =>
          nextId("mcp").pipe(
            Effect.map((id) => ({
              credential: `code-${id}`,
              expiresAt: new Date(Date.now() + 300_000).toISOString(),
            })),
          ),
        ...(yield* AgentsDevicesApi.makeMemory),
        ...(yield* AgentsSourceControlApi.makeMemory),
        ...(yield* AgentsProvidersApi.makeMemory),
      } satisfies SettingsAgentsApi["Service"];
    }),
  );

export const layerMemory = makeMemory();
