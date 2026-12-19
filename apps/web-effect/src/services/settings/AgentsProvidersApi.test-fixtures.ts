import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { type AgentsAuthState } from "../../domain/settings/AgentsModel.ts";
import type {
  AgentsAcpSessions,
  AgentsAcpConfigurableProvider,
  AgentsInstallState,
} from "../../domain/settings/AgentsProvidersModel.ts";
import { type AgentsProvidersApi, applySettingsPatch } from "./AgentsProvidersApi.ts";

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
  // Each instance's install, pushed as the server's install subscription pushes it.
  const installsRef = yield* SubscriptionRef.make<Readonly<Record<string, AgentsInstallState>>>({});
  const installed: AgentsInstallState = {
    ...installIdle,
    phase: "succeeded",
    installedVersion: "1.0.0",
    version: "1.0.0",
    source: "managed",
    executablePath: "/home/user/.t3/runtimes/codex/1.0.0/codex",
  };
  const sessionsRef = yield* Ref.make<AgentsAcpSessions>({
    sessions: [
      {
        sessionId: "session-1",
        cwd: "/repo",
        title: "Fix the flaky test",
        updatedAt: "2026-01-01T00:00:00.000Z",
        importedThreadId: null,
      },
    ],
    nextCursor: null,
    canLoad: true,
    canResume: false,
    canDelete: true,
  });
  const acpProvidersRef = yield* Ref.make<ReadonlyArray<AgentsAcpConfigurableProvider>>([
    {
      providerId: "openai",
      supported: ["openai", "responses"],
      required: false,
      current: { apiType: "openai", baseUrl: "https://api.openai.com/v1" },
    },
  ]);
  const shape: AgentsProvidersApi = {
    providerSettings: Ref.get(settingsRef).pipe(
      Effect.map((settings) => ({
        settings,
        managedPolicy: null,
        projectProviderOverrides: true,
        canManageProviders: true,
        canReadThreads: true,
        canOperateThreads: true,
      })),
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
    authCallbackMode: Effect.succeed("server"),
    signInRouting: Effect.succeed({
      environmentId: EnvironmentId.make("env-memory"),
      clientCallback: false,
      remoteWeb: false,
      primaryAuthEnvironmentId: null,
    }),
    chatGptReconnectProfile: () => Effect.succeed(null),
    chatGptImportProfile: ({ instanceId }) =>
      Effect.succeed({ ...idle(instanceId), phase: "succeeded" }),
    chatGptHandoffUpdates: () => Stream.empty,
    signInReturnUrl: (instanceId) =>
      Effect.succeed(`http://localhost:3773/settings/providers?instanceId=${instanceId}`),
    openSignInPage: () => Effect.succeed(true),
    providerInstallUpdates: (instanceId) =>
      SubscriptionRef.changes(installsRef).pipe(
        Stream.map((installs) => installs[instanceId] ?? installIdle),
      ),
    startProviderInstall: (instanceId) =>
      SubscriptionRef.update(installsRef, (installs) => ({
        ...installs,
        [instanceId]: installed,
      })).pipe(Effect.as(installed)),
    cancelProviderInstall: () => Effect.succeed({ ...installIdle, phase: "cancelled" }),
    searchAcpRegistry: (query) =>
      Effect.succeed(
        [
          {
            id: "gemini",
            name: "Gemini CLI",
            version: "1.2.0",
            description: "Google's coding agent",
            icon: null,
            website: null,
            repository: null,
            distribution: "npx" as const,
          },
          {
            id: "goose",
            name: "Goose",
            version: "0.9.0",
            description: "An open agent",
            icon: null,
            website: null,
            repository: "https://github.com/block/goose",
            distribution: "npx" as const,
          },
        ].filter((agent) => agent.name.toLowerCase().includes(query.trim().toLowerCase())),
      ),
    prepareAcpAgent: (agentId) =>
      Effect.succeed({ agentId, version: "1.0.0", distribution: "npx" as const }),
    uninstallAcpManagedBinary: () => Effect.void,
    listAcpSessions: () => Ref.get(sessionsRef),
    importAcpSession: ({ sessionId }) =>
      Ref.modify(sessionsRef, (state) => {
        const imported = state.sessions.some(
          (session) => session.sessionId === sessionId && session.importedThreadId === null,
        );
        return [
          { threadId: ThreadId.make("thread-imported"), imported },
          {
            ...state,
            sessions: state.sessions.map((session) =>
              session.sessionId === sessionId
                ? { ...session, importedThreadId: ThreadId.make("thread-imported") }
                : session,
            ),
          },
        ];
      }),
    deleteAcpSession: ({ sessionId }) =>
      Ref.update(sessionsRef, (state) => ({
        ...state,
        sessions: state.sessions.filter((session) => session.sessionId !== sessionId),
      })),
    listAcpProviders: () => Ref.get(acpProvidersRef),
    setAcpProvider: ({ providerId, apiType, baseUrl }) =>
      Ref.update(acpProvidersRef, (providers) =>
        providers.map((provider) =>
          provider.providerId === providerId
            ? { ...provider, current: { apiType, baseUrl } }
            : provider,
        ),
      ),
    disableAcpProvider: ({ providerId }) =>
      Ref.update(acpProvidersRef, (providers) =>
        providers.map((provider) =>
          provider.providerId === providerId ? { ...provider, current: null } : provider,
        ),
      ),
    logoutAcp: () => Effect.void,
    listTextGeneratorModels: () =>
      Effect.succeed([
        { id: "gpt-4o-mini", name: "GPT-4o mini" },
        { id: "llama-3", name: "Llama 3" },
      ]),
    testTextGeneratorModel: () => Effect.void,
  };
  return shape;
});
