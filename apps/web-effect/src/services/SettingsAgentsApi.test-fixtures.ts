import {
  AuthSessionId,
  type CodexMcpToolApproval,
  EnvironmentId,
  type McpServerConfig,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Record from "effect/Record";
import * as Ref from "effect/Ref";
import {
  type AgentsAccess,
  type AgentsAuthState,
  type AgentsDeviceState,
  type AgentsEnvironment,
  type AgentsLiveProvider,
  type AgentsPeerLink,
  type AgentsSourceControl,
} from "../domain/settings/AgentsModel.ts";
import * as AgentsDevicesApiFixtures from "./settings/AgentsDevicesApi.test-fixtures.ts";
import * as AgentsProvidersApiFixtures from "./settings/AgentsProvidersApi.test-fixtures.ts";
import * as AgentsSourceControlApiFixtures from "./settings/AgentsSourceControlApi.test-fixtures.ts";
import * as AgentsMcpToolsApiFixtures from "./settings/AgentsMcpToolsApi.test-fixtures.ts";
import { SettingsAgentsApi } from "./SettingsAgentsApi.ts";

const MEMORY_NOW = "2026-01-01T00:00:00.000Z";

export const memoryProvider = (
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
  environmentLabel: "Memory server",
  serverVersion: "0.0.0-memory",
  platform: "darwin",
  cwd: "/repo",
  providers: [
    memoryProvider(ProviderInstanceId.make("codex"), "codex", {
      version: "0.50.0",
      authLabel: "ChatGPT Pro",
      authEmail: "dev@example.com",
      canLogout: true,
      models: [
        { slug: "gpt-5", name: "GPT-5", isCustom: false },
        { slug: "gpt-5-mini", name: "GPT-5 mini", isCustom: false },
      ],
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
  secretSources: [],
  secretSourceCheck: false,
  textGeneratorUpdates: true,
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
  /** Each project's own MCP servers, as the gateway lists them. */
  readonly projectMcpServers?: Readonly<Record<string, Record<string, McpServerConfig>>>;
  /** Sees each provider refresh the page asks for. */
  readonly onRefreshProviders?: (
    instanceId: ProviderInstanceId | null,
    options: { readonly reloadSecrets?: boolean } | undefined,
  ) => void;
  /** Sees each "Always allow in this project" answer the page forgets. */
  readonly onRevokeToolApprovals?: (approvals: ReadonlyArray<CodexMcpToolApproval>) => void;
}

const defaultMemoryAccess: AgentsAccess = {
  pairingLinks: [],
  clientSessions: [
    {
      sessionId: AuthSessionId.make("session-current"),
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
      label: "Living room iPad",
      detail: null,
      deviceType: "tablet",
      deviceInfo: ["iPadOS"],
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
      label: "Git",
      isProvider: false,
      implemented: true,
      executable: "git",
      status: "available",
      version: "2.47.0",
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
        refreshProviders: (instanceId, refreshOptions) =>
          Effect.sync(() => options.onRefreshProviders?.(instanceId, refreshOptions)),
        updateProvider: ({ instanceId, targetVersion }) =>
          Ref.update(environmentRef, (environment) => ({
            ...environment,
            providers: environment.providers.map((provider) =>
              provider.instanceId === instanceId && provider.versionAdvisory
                ? {
                    ...provider,
                    version: targetVersion ?? provider.versionAdvisory.latestVersion,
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
          // The page hides links that expired by its wall clock, so these never expire in a test.
          const expiresAt = "2099-01-01T00:15:00.000Z";
          yield* Ref.update(accessRef, (access) => ({
            ...access,
            pairingLinks: [
              ...access.pairingLinks,
              { id, label, scopes, createdAt: MEMORY_NOW, expiresAt },
            ],
          }));
          return { id, credential: `code-${id}`, expiresAt };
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
        // The same links as the server would list them, for the map and per-host sections.
        peerLinkSummaries: Ref.get(peerLinksRef).pipe(
          Effect.map((links) =>
            links.flatMap((link) => {
              const status = link.status;
              return status === "reachable" || status === "unreachable" || status === "expired"
                ? [
                    {
                      environmentId: link.environmentId,
                      label: link.label,
                      urls: link.urls,
                      access: link.access,
                      status,
                      linkedAt: DateTime.makeUnsafe(link.linkedAt),
                      expiresAt: DateTime.makeUnsafe(link.expiresAt),
                      lastReachedAt: null,
                      lastError: link.lastError,
                    },
                  ]
                : [];
            }),
          ),
        ),
        checkSecretSource: (source) =>
          Effect.succeed(
            source.reference.endsWith("/missing")
              ? { _tag: "Failed" as const, detail: "Item not found" }
              : { _tag: "Resolved" as const },
          ),
        mintMcpCode: () =>
          nextId("mcp").pipe(
            Effect.map((id) => ({
              credential: `code-${id}`,
              expiresAt: new Date(Date.now() + 300_000).toISOString(),
            })),
          ),
        ...(yield* AgentsDevicesApiFixtures.makeMemory),
        ...(yield* AgentsSourceControlApiFixtures.makeMemory),
        ...(yield* AgentsMcpToolsApiFixtures.makeMemory(options.projectMcpServers)),
        revokeToolApprovals: (approvals) =>
          Effect.sync(() => options.onRevokeToolApprovals?.(approvals)),
        ...(yield* AgentsProvidersApiFixtures.makeMemory),
      } satisfies SettingsAgentsApi["Service"];
    }),
  );

export const layerMemory = makeMemory();
