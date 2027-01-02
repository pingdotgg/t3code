import { configuredSecretSources } from "@t3tools/client-runtime/secret-request";
import type { EnvironmentAccessLists } from "@t3tools/client-runtime/environment-access";
import {
  AuthClientMetadata,
  AuthClientMetadataDeviceType,
  AuthConnectDevice,
  AuthConnectDeviceRequest,
  AuthEnvironmentScope,
  AuthMcpClientAccess,
  ServerAuthSessionMethod,
} from "@t3tools/contracts/auth";
import { AuthSessionId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  ProviderDriverKind,
  ProviderInstanceConfig,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import { ProviderAuthState } from "@t3tools/contracts/providerSetup";
import { SecretProviderConfig, ServerSettings } from "@t3tools/contracts/settings";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import {
  type ServerConfig,
  ServerProvider,
  ServerProviderAuthStatus,
  ServerProviderState,
} from "@t3tools/contracts/server";
import * as Query from "effect/ui/Query";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import { mSource } from "gt-i18n";

import { AgentsSourceControlAccount } from "./AgentsSourceControlModel.ts";

/** Settings data the Providers, Secrets, Devices, Browser and Source Control sections share. */
export const AgentsEnvironmentTag = Query.Tag("settings-agents/environment");
export const AgentsAccessTag = Query.Tag("settings-agents/access");
export const AgentsPeerLinksTag = Query.Tag("settings-agents/peer-links");
export const AgentsDevicesTag = Query.Tag("settings-agents/devices");
export const AgentsSourceControlTag = Query.Tag("settings-agents/source-control");

export const AgentsProviderModel = Schema.Struct({
  slug: Schema.String,
  name: Schema.String,
  isCustom: Schema.Boolean,
  /** The model offers a fast service tier, which the models list labels "Fast mode". */
  fastMode: Schema.optionalKey(Schema.Boolean),
});
export type AgentsProviderModel = typeof AgentsProviderModel.Type;

export const AgentsProviderSkill = Schema.Struct({
  name: Schema.String,
  description: Schema.NullOr(Schema.String),
  enabled: Schema.Boolean,
});
export type AgentsProviderSkill = typeof AgentsProviderSkill.Type;

export const AgentsVersionAdvisory = Schema.Struct({
  status: Schema.String,
  currentVersion: Schema.NullOr(Schema.String),
  latestVersion: Schema.NullOr(Schema.String),
  updateCommand: Schema.NullOr(Schema.String),
  canUpdate: Schema.Boolean,
  message: Schema.NullOr(Schema.String),
});
export type AgentsVersionAdvisory = typeof AgentsVersionAdvisory.Type;

/** What the server last reported about one provider instance. */
export const AgentsLiveProvider = Schema.Struct({
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  displayName: Schema.NullOr(Schema.String),
  status: ServerProviderState,
  enabled: Schema.Boolean,
  installed: Schema.Boolean,
  version: Schema.NullOr(Schema.String),
  message: Schema.NullOr(Schema.String),
  checkedAt: Schema.String,
  canInstall: Schema.optionalKey(Schema.Boolean),
  /** T3 Code manages this CLI's own copy, so an install downloads it rather than run a script. */
  managedRuntime: Schema.optionalKey(Schema.Boolean),
  authStatus: ServerProviderAuthStatus,
  authType: Schema.NullOr(Schema.String),
  authLabel: Schema.NullOr(Schema.String),
  authEmail: Schema.NullOr(Schema.String),
  canLogout: Schema.Boolean,
  /** Why a signed-in account can't be signed out here (client-runtime's providerSignOutBlocked). */
  signOutBlocked: Schema.NullOr(Schema.String),
  canAuthenticate: Schema.Boolean,
  documentationUrl: Schema.NullOr(Schema.String),
  models: Schema.Array(AgentsProviderModel),
  skills: Schema.Array(AgentsProviderSkill),
  slashCommandCount: Schema.Number,
  /** False when the provider cannot write titles and other short text (apps/web filters these out). */
  supportsTextGeneration: Schema.optionalKey(Schema.Boolean),
  versionAdvisory: Schema.NullOr(AgentsVersionAdvisory),
  compatibilityStatus: Schema.NullOr(Schema.String),
  compatibilityMessage: Schema.NullOr(Schema.String),
  updateStatus: Schema.NullOr(Schema.String),
  updateMessage: Schema.NullOr(Schema.String),
});
export type AgentsLiveProvider = typeof AgentsLiveProvider.Type;

export const AgentsSecretProvider = Schema.Struct({
  id: SecretProviderId,
  kind: Schema.String,
  label: Schema.String,
  account: Schema.NullOr(Schema.String),
  /** What reads from this provider, so removing it can say what will be unset. */
  uses: Schema.Array(Schema.Struct({ id: Schema.String, label: Schema.String })),
});
export type AgentsSecretProvider = typeof AgentsSecretProvider.Type;

/** A secret provider as settings store it, with its id: what a secret field can read from. */
export const SecretSource = Schema.Struct({ id: SecretProviderId, ...SecretProviderConfig.fields });
export type SecretSource = typeof SecretSource.Type;

/** apps/web's useSecretSources: none where the server cannot read references. */
export const secretSourcesOf = (config: ServerConfig): Array<SecretSource> =>
  config.featureFlags?.secretProviders === true && config.secretReferences === true
    ? Record.collect(config.settings.secretProviders, (id, provider) => ({
        id,
        ...provider,
      })).filter((source) => configuredSecretSources({ [source.id]: source }).length > 0)
    : [];

export const AgentsEnvironment = Schema.Struct({
  environmentId: EnvironmentId,
  environmentLabel: Schema.String,
  serverVersion: Schema.String,
  platform: Schema.String,
  cwd: Schema.String,
  providers: Schema.Array(AgentsLiveProvider),
  /** The snapshot's providers as the server sent them, read until a status push arrives. */
  serverProviders: Schema.optionalKey(Schema.Array(ServerProvider)),
  providerInstances: Schema.Record(ProviderInstanceId, ProviderInstanceConfig),
  hiddenModels: Schema.Record(ProviderInstanceId, Schema.Array(Schema.String)),
  secretProviderSettings: Schema.Boolean,
  secretProviders: Schema.Array(AgentsSecretProvider),
  /** Providers a secret setting can read from; empty where the server cannot read references. */
  secretSources: Schema.Array(SecretSource),
  /** Whether the server can check that a secret reference resolves. */
  secretSourceCheck: Schema.Boolean,
  /** Settings patches take `{ update }` text generator entries; older servers reject them. */
  textGeneratorUpdates: Schema.Boolean,
  enableAgentBrowserAccess: Schema.Boolean,
  enableDeviceSupport: Schema.Boolean,
  enableAgentDeviceAccess: Schema.Boolean,
  /** Read by the Browser and Devices rows' inheritance icons. */
  projectSettingsOverrides: ServerSettings.fields.projectSettingsOverrides,
  offeredSourceControlProviders: Schema.Record(Schema.String, Schema.Boolean),
});
export type AgentsEnvironment = typeof AgentsEnvironment.Type;

export const AgentsAuthState = Schema.Struct({
  instanceId: ProviderInstanceId,
  phase: ProviderAuthState.fields.phase,
  flowId: Schema.NullOr(Schema.String),
  url: Schema.NullOr(Schema.String),
  userCode: Schema.NullOr(Schema.String),
  /** Set when the browser step waits for the user to accept before the link is opened. */
  consentInteractionId: Schema.NullOr(Schema.String),
  message: Schema.NullOr(Schema.String),
  /** The step the flow waits on: browser, deviceCode, terminal or credentials. */
  interactionType: Schema.optionalKey(Schema.NullOr(Schema.String)),
  interactionId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  terminalOutput: Schema.optionalKey(Schema.String),
  /** The server's count of terminal output so far, so a redraw writes only what is new. */
  terminalOutputOffset: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  credentialFields: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ name: Schema.String, label: Schema.String, secret: Schema.Boolean }),
    ),
  ),
  methods: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        name: Schema.String,
        description: Schema.NullOr(Schema.String),
        type: Schema.String,
        canRemove: Schema.Boolean,
        accountEmail: Schema.NullOr(Schema.String),
      }),
    ),
  ),
});
export type AgentsAuthState = typeof AgentsAuthState.Type;

export const AgentsPairingLink = Schema.Struct({
  id: Schema.String,
  label: Schema.NullOr(Schema.String),
  scopes: Schema.Array(Schema.String),
  createdAt: Schema.String,
  expiresAt: Schema.String,
  /** Set while a T3 Connect device waits for approval on this link. */
  connectRequest: Schema.optionalKey(
    Schema.Struct({ verificationCode: Schema.String, client: Schema.NullOr(Schema.String) }),
  ),
});
export type AgentsPairingLink = typeof AgentsPairingLink.Type;

export const AgentsClientSession = Schema.Struct({
  sessionId: AuthSessionId,
  label: Schema.String,
  detail: Schema.NullOr(Schema.String),
  method: Schema.String,
  scopes: Schema.Array(Schema.String),
  issuedAt: Schema.String,
  lastConnectedAt: Schema.NullOr(Schema.String),
  connected: Schema.Boolean,
  current: Schema.Boolean,
  /** The kind of device, which the view names in the app language. */
  deviceType: Schema.optionalKey(AuthClientMetadataDeviceType),
  /** OS, browser and address, as apps/web lists them under the client after its device type. */
  deviceInfo: Schema.optionalKey(Schema.Array(Schema.String)),
  /** A T3 Connect device's session, which signs back in on its own while approval is off. */
  cloudConnect: Schema.optionalKey(Schema.Boolean),
});
export type AgentsClientSession = typeof AgentsClientSession.Type;

export const AgentsConnectDevice = Schema.Struct({
  proofKeyThumbprint: Schema.String,
  verificationCode: Schema.String,
  /** What the device says it is (label, OS, browser, address), or null when it said nothing. */
  client: Schema.NullOr(Schema.String),
  /** The shortest name it gave, or null. */
  name: Schema.NullOr(Schema.String),
  approvedAt: Schema.String,
});
export type AgentsConnectDevice = typeof AgentsConnectDevice.Type;

const AccessPairingLink = Schema.Struct({
  id: Schema.String,
  scopes: Schema.Array(AuthEnvironmentScope),
  subject: Schema.String,
  label: Schema.optionalKey(Schema.String),
  createdAt: Schema.String,
  expiresAt: Schema.String,
  connectDeviceRequest: Schema.optionalKey(AuthConnectDeviceRequest),
});

const AccessClientSession = Schema.Struct({
  sessionId: AuthSessionId,
  subject: Schema.String,
  scopes: Schema.Array(AuthEnvironmentScope),
  method: ServerAuthSessionMethod,
  client: AuthClientMetadata,
  issuedAt: Schema.String,
  expiresAt: Schema.String,
  lastConnectedAt: Schema.NullOr(Schema.String),
  connected: Schema.Boolean,
  current: Schema.Boolean,
  proofKeyThumbprint: Schema.optionalKey(Schema.String),
});

/** client-runtime's `EnvironmentAccessLists`, which keeps the keys and scopes the matrix needs. */
export const AccessLists = Schema.Struct({
  pairingLinks: Schema.Array(AccessPairingLink),
  connectDeviceRequests: Schema.Array(AccessPairingLink),
  clientSessions: Schema.Array(AccessClientSession),
  connectDevices: Schema.NullOr(Schema.Array(AuthConnectDevice)),
});
type ListsMatch<A extends EnvironmentAccessLists> = A;
export type AccessLists = ListsMatch<typeof AccessLists.Type>;

export const AgentsAccess = Schema.Struct({
  pairingLinks: Schema.Array(AgentsPairingLink),
  clientSessions: Schema.Array(AgentsClientSession),
  connectDevices: Schema.Array(AgentsConnectDevice),
  /** The snapshot as client-runtime lists it, for the shared rules; null without one. */
  lists: Schema.NullOr(AccessLists),
});
export type AgentsAccess = typeof AgentsAccess.Type;

export const AgentsCreatedPairing = Schema.Struct({
  id: Schema.String,
  credential: Schema.String,
  expiresAt: Schema.String,
});
export type AgentsCreatedPairing = typeof AgentsCreatedPairing.Type;

export const AgentsPeerLink = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  urls: Schema.Array(Schema.String),
  access: AuthMcpClientAccess,
  status: Schema.String,
  linkedAt: Schema.String,
  expiresAt: Schema.String,
  lastError: Schema.NullOr(Schema.String),
});
export type AgentsPeerLink = typeof AgentsPeerLink.Type;

export const AgentsToolVersion = Schema.Struct({
  requiredVersion: Schema.String,
  installedVersions: Schema.Array(Schema.String),
  runningVersion: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type AgentsToolVersion = typeof AgentsToolVersion.Type;

export const AgentsDeviceHost = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  label: Schema.String,
  status: Schema.String,
  detail: Schema.NullOr(Schema.String),
  platforms: Schema.Array(Schema.String),
  hub: Schema.NullOr(AgentsToolVersion),
  agent: Schema.NullOr(AgentsToolVersion),
});
export type AgentsDeviceHost = typeof AgentsDeviceHost.Type;

export const AgentsDeviceState = Schema.Struct({
  hostStatus: Schema.String,
  hostStatusDetail: Schema.NullOr(Schema.String),
  agentAccessEnabled: Schema.Boolean,
  supportsToolUpdate: Schema.Boolean,
  supportsToolInspection: Schema.Boolean,
  hosts: Schema.Array(AgentsDeviceHost),
  deviceCount: Schema.Number,
  sessionCount: Schema.Number,
});
export type AgentsDeviceState = typeof AgentsDeviceState.Type;

export const AgentsSourceControlItem = Schema.Struct({
  kind: Schema.String,
  label: Schema.String,
  isProvider: Schema.Boolean,
  implemented: Schema.Boolean,
  executable: Schema.NullOr(Schema.String),
  status: Schema.String,
  version: Schema.NullOr(Schema.String),
  installHint: Schema.String,
  authStatus: Schema.NullOr(Schema.String),
  account: Schema.NullOr(Schema.String),
  authDetail: Schema.NullOr(Schema.String),
  /** Every CLI login discovery found, for choosing one per hostname. */
  accounts: Schema.optionalKey(Schema.Array(AgentsSourceControlAccount)),
  /** The server is configured to sign in through the host's app. */
  appSignIn: Schema.optionalKey(Schema.Boolean),
});
export type AgentsSourceControlItem = typeof AgentsSourceControlItem.Type;

export const AgentsSourceControl = Schema.Struct({
  versionControlSystems: Schema.Array(AgentsSourceControlItem),
  sourceControlProviders: Schema.Array(AgentsSourceControlItem),
});
export type AgentsSourceControl = typeof AgentsSourceControl.Type;

export const AgentsMcpCode = Schema.Struct({
  credential: Schema.String,
  expiresAt: Schema.String,
});
export type AgentsMcpCode = typeof AgentsMcpCode.Type;

/** The settings fields the Agents sections write, in plain values; the live API brands them. */
export const AgentsSettingsPatch = Schema.Struct({
  enableAgentBrowserAccess: Schema.optionalKey(Schema.Boolean),
  enableDeviceSupport: Schema.optionalKey(Schema.Boolean),
  enableAgentDeviceAccess: Schema.optionalKey(Schema.Boolean),
  offeredSourceControlProviders: Schema.optionalKey(Schema.Record(Schema.String, Schema.Boolean)),
  secretProviders: Schema.optionalKey(
    Schema.Record(
      SecretProviderId,
      Schema.NullOr(Schema.Struct({ label: Schema.String, account: Schema.String })),
    ),
  ),
  setModelsHidden: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        instanceId: ProviderInstanceId,
        model: Schema.String,
        hidden: Schema.Boolean,
      }),
    ),
  ),
});
export type AgentsSettingsPatch = typeof AgentsSettingsPatch.Type;

/** Older servers save an instance without the fields their schema lacks (e.g. `usageAccess`). */
export const providerInstanceFieldsDropped = (
  sent: ProviderInstanceConfig,
  saved: ProviderInstanceConfig | undefined,
): boolean => {
  if (saved === undefined) return false;
  const savedKeys = new Set(
    Object.entries(saved)
      .filter(([, value]) => value !== undefined)
      .map(([key]) => key),
  );
  return Object.entries(sent).some(
    ([key, value]) => key !== "config" && value !== undefined && !savedKeys.has(key),
  );
};

/**
 * `label: detail` for a failed call. `label` may be a `msg()` string; services have no locale, so
 * it resolves to English.
 */
export const agentsErrorText = (label: string) => (error: unknown) => {
  if (error !== null && typeof error === "object") {
    const record = error as {
      readonly message?: unknown;
      readonly detail?: unknown;
      readonly reason?: unknown;
    };
    const detail = [record.detail, record.reason, record.message].find(
      (value): value is string => typeof value === "string" && value.length > 0,
    );
    if (detail !== undefined) return `${mSource(label)}: ${detail}`;
  }
  return `${mSource(label)}: ${String(error)}`;
};
