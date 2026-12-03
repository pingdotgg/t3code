import {
  DEFAULT_SERVER_SETTINGS,
  ProviderInstanceId,
  ThreadId,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { type AgentsAuthState } from "../../domain/settings/AgentsModel.ts";
import type {
  AgentsAcpSessions,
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
            description: "Google's coding agent",
            icon: null,
            website: null,
          },
          {
            id: "goose",
            name: "Goose",
            version: "0.9.0",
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
