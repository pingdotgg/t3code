import * as Fiber from "effect/Fiber";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import {
  CALM_HOST_PRESSURE,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type Project,
  ProjectId,
  ProviderInstanceId,
  SecretRef,
  type ServerSettingsPatch,
  ThreadId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { Tool } from "effect/ai";

import * as Codespaces from "../../../codespaces/Codespaces.ts";
import * as Environment from "../../../environment/ServerEnvironment.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as Projects from "../../../project/ProjectService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as EnvironmentHandlers from "./handlers.ts";
import { EnvironmentToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:preferences");
const threadId = ThreadId.make("thread:preferences");
it.effect(
  "exposes object parameters and requires explicit agent opt-in for Codespaces writes",
  () =>
    Effect.gen(function* () {
      const enabled = yield* Ref.make(false);
      const runs = yield* Ref.make(0);
      const input = {
        action: "stop" as const,
        name: "test-space",
        clientRequestId: "stop-request-1",
      };
      const dependencies = Layer.mergeAll(
        ThreadCommandExecutor.layer,
        Layer.mock(HostResources.HostResources)({}),
        Layer.mock(McpSignIn.McpSignIn)({}),
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId,
          requestNamespace: "provider:codespaces",
          thread: {
            threadId,
            providerSessionId: "provider:codespaces",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
        }),
        Layer.mock(Environment.ServerEnvironment)({
          getDescriptor: Effect.succeed({
            environmentId,
            label: "Test",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.0",
            capabilities: { repositoryIdentity: false, codespaces: true },
          }),
        }),
        Layer.mock(Settings.ServerSettingsService)({}),
        Layer.mock(Codespaces.Codespaces)({
          snapshot: Ref.get(enabled).pipe(
            Effect.map((agentAccessEnabled) => ({
              configuration: {
                releaseBaseUrl: "",
                archiveVersion: "",
                remoteScriptPath: "",
                publicUrlTemplate: "",
                networkAccess: false,
                agentAccessEnabled,
              },
              operations: [],
              environments: [],
            })),
          ),
          run: () =>
            Ref.update(runs, (value) => value + 1).pipe(
              Effect.as({
                ...input,
                status: "running" as const,
                stage: "accepted",
                message: "Accepted",
                createdAt: "2026-10-08T00:00:00Z",
              }),
            ),
        }),
      );
      // The MCP registrar rejects a union at the root of tool parameters.
      expect(Tool.getJsonSchema(EnvironmentToolkit.tools.codespaces_run).type).toBe("object");
      yield* Effect.gen(function* () {
        const toolkit = yield* EnvironmentToolkit;
        const denied = yield* toolkit
          .handle("codespaces_run", { input })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(denied.at(-1)?.result).toMatchObject({ code: "capability_denied" });
        expect(yield* Ref.get(runs)).toBe(0);
        yield* Ref.set(enabled, true);
        const accepted = yield* toolkit
          .handle("codespaces_run", { input })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(accepted.at(-1)?.result).toMatchObject({ action: "stop", status: "running" });
        expect(yield* Ref.get(runs)).toBe(1);
      }).pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
            Layer.provideMerge(dependencies),
          ),
        ),
      );
    }),
);
const projectId = ProjectId.make("project:preferences");

const layerEnvironment = (overrides: {
  readonly getThreadShell: ThreadManagement.ThreadManagementService["Service"]["getThreadShell"];
  readonly updateSettings?: Settings.ServerSettingsService["Service"]["updateSettings"];
  readonly updateProjectMcpServer?: Settings.ServerSettingsService["Service"]["updateProjectMcpServer"];
  readonly consumeSecret?: SecretRequests.SecretRequests["Service"]["consume"];
  readonly settings?: typeof DEFAULT_SERVER_SETTINGS;
}) =>
  Layer.mergeAll(
    ThreadCommandExecutor.layer,
    Layer.mock(Codespaces.Codespaces)({}),
    Layer.mock(McpSignIn.McpSignIn)({
      // Saves as settings would; sign-in cleanup is McpSignIn's own concern, tested there.
      saveServer: ({ name, config }) =>
        overrides.updateSettings === undefined
          ? Effect.die("updateSettings not mocked")
          : overrides.updateSettings({ mcpServers: { [name]: config } }),
    }),
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId,
      requestNamespace: "provider:preferences",
      thread: {
        threadId,
        providerSessionId: "provider:preferences",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set(["orchestration" as const]),
      issuedAt: 0,
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: overrides.getThreadShell,
    }),
    Layer.mock(Environment.ServerEnvironment)({
      getDescriptor: Effect.succeed({
        environmentId,
        label: "Test",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.0.0",
        capabilities: { repositoryIdentity: false },
      }),
    }),
    Layer.mock(Settings.ServerSettingsService)({
      getSettings: Effect.succeed(overrides.settings ?? DEFAULT_SERVER_SETTINGS),
      ...(overrides.updateSettings === undefined
        ? {}
        : { updateSettings: overrides.updateSettings }),
      ...(overrides.updateProjectMcpServer === undefined
        ? {}
        : { updateProjectMcpServer: overrides.updateProjectMcpServer }),
    }),
    Layer.mock(Projects.ProjectService)({
      getById: (id) =>
        id === projectId
          ? Effect.succeedSome({ id: projectId } as unknown as Project)
          : Effect.succeedNone,
    }),
    Layer.mock(SecretRequests.SecretRequests)(
      overrides.consumeSecret === undefined ? {} : { consume: overrides.consumeSecret },
    ),
    Layer.mock(HostResources.HostResources)({
      read: Effect.succeed({
        sampledAt: 0,
        cpuUtilization: 0.934,
        cpuCount: 16,
        availableMemoryBytes: 3.26e9,
        totalMemoryBytes: 64e9,
        diskFreeBytes: 812e9,
        diskTotalBytes: 2e12,
      }),
      readPressure: Effect.succeed({ ...CALM_HOST_PRESSURE, memory: "severe", cpu: "elevated" }),
    }),
  );

it.effect("t3_mcp_server_update saves a secretRef as a secret and never shows it back", () => {
  const ref = SecretRef.make("secret-ref:linear");
  const clientRef = SecretRef.make("secret-ref:linear-client");
  let saved: ServerSettingsPatch | undefined;
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "linear",
        server: {
          url: "https://mcp.linear.app/mcp",
          headers: {
            Authorization: { secretRef: ref, prefix: "Bearer " },
            "X-Team": "${LINEAR_TEAM}",
          },
          oauth: { clientId: "lin-client", clientSecret: { secretRef: clientRef } },
        },
      })
      .pipe(Stream.unwrap, Stream.runCollect);

    expect(saved?.mcpServers?.linear?.transport).toEqual({
      type: "http",
      url: "https://mcp.linear.app/mcp",
      headers: [
        { name: "Authorization", value: "Bearer lin-secret", sensitive: true },
        { name: "X-Team", value: "${LINEAR_TEAM}", sensitive: false },
      ],
      oauth: { clientId: "lin-client", clientSecret: { value: "client-secret", sensitive: true } },
    });
    expect(result.at(-1)?.result).toEqual({
      servers: {
        linear: {
          enabled: true,
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: { stored: true }, "X-Team": "${LINEAR_TEAM}" },
          oauth: { clientId: "lin-client", clientSecret: { stored: true } },
        },
      },
    });
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(
          layerEnvironment({
            getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
            consumeSecret: (input) =>
              input.ref === ref
                ? Effect.succeed("lin-secret")
                : input.ref === clientRef
                  ? Effect.succeed("client-secret")
                  : Effect.die("unexpected secretRef"),
            updateSettings: (patch) =>
              Effect.sync(() => {
                saved = patch;
                return {
                  ...DEFAULT_SERVER_SETTINGS,
                  mcpServers: { linear: patch.mcpServers!.linear! },
                };
              }),
          }),
        ),
      ),
    ),
  );
});

it.effect("t3_mcp_server_update refuses to keep a secret across a change of transport", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "linear",
        server: { command: "linear-mcp", env: { Authorization: { stored: true } } },
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(result.at(-1)?.result).toMatchObject({ code: "invalid_request" });
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(
          layerEnvironment({
            getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              mcpServers: {
                linear: {
                  enabled: true,
                  transport: {
                    type: "http",
                    url: "https://mcp.linear.app/mcp",
                    headers: [
                      { name: "Authorization", value: "Bearer lin-secret", sensitive: true },
                    ],
                  },
                },
              },
            },
            updateSettings: () => Effect.die("must not save"),
          }),
        ),
      ),
    ),
  ),
);

it.effect("t3_mcp_server_update with projectId switches the environment's server there", () => {
  const linear = {
    enabled: true,
    transport: {
      type: "http" as const,
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
    },
  };
  let saved: unknown;
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", { projectId, name: "docs", server: { enabled: false } })
      .pipe(Stream.unwrap, Stream.runCollect);

    expect(saved).toEqual([projectId, "docs", { enabled: false }]);
    expect(result.at(-1)?.result).toEqual({
      servers: {
        linear: {
          enabled: true,
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: { stored: true } },
        },
        docs: { enabled: false },
      },
    });
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(
          layerEnvironment({
            getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              mcpServers: {
                docs: {
                  enabled: true,
                  transport: { type: "stdio", command: "docs-mcp", args: [], env: [] },
                },
              },
              projectSettingsOverrides: {
                [projectId]: { defaultAutoPull: false, mcpServers: { linear } },
              },
            },
            updateProjectMcpServer: (id, name, server) =>
              Effect.sync(() => {
                saved = [id, name, server];
                return {
                  ...DEFAULT_SERVER_SETTINGS,
                  projectSettingsOverrides: {
                    [id]: { mcpServers: { linear, [name]: server! } },
                  },
                };
              }),
          }),
        ),
      ),
    ),
  );
});

it.effect("refuses a preferences update when the caller's turn ends while it waits", () =>
  Effect.gen(function* () {
    const caller = yield* Ref.make<OrchestrationV2ThreadShell>(liveThreadShell(threadId));
    const updates = yield* Ref.make(0);
    const checked = yield* Deferred.make<void>();
    const layerDependencies = Layer.mergeAll(
      ThreadCommandExecutor.layer,
      Layer.mock(HostResources.HostResources)({}),
      Layer.mock(McpSignIn.McpSignIn)({}),
      Layer.mock(Codespaces.Codespaces)({}),
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId,
        requestNamespace: "provider:preferences",
        thread: {
          threadId,
          providerSessionId: "provider:preferences",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration" as const]),
        issuedAt: 0,
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: () =>
          Ref.get(caller).pipe(Effect.tap(() => Deferred.succeed(checked, undefined))),
      }),
      Layer.mock(Environment.ServerEnvironment)({
        getDescriptor: Effect.succeed({
          environmentId,
          label: "Test",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0",
          capabilities: { repositoryIdentity: false },
        }),
      }),
      Layer.mock(Settings.ServerSettingsService)({
        getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
        updateSettings: () =>
          Ref.update(updates, (count) => count + 1).pipe(Effect.as(DEFAULT_SERVER_SETTINGS)),
      }),
    );
    yield* Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const holder = yield* executor
        .withLock(
          threadId,
          Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(held);
      const update = yield* toolkit
        .handle("t3_environment_preferences_update", { newWorktreesStartFromOrigin: true })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.forkChild);
      yield* Deferred.await(checked);
      yield* Ref.update(caller, (shell) => ({ ...shell, activeRunId: null }));
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(holder);
      const result = yield* Fiber.join(update);
      expect(result.at(-1)?.result).toMatchObject({ code: "parent_not_active" });
      expect(yield* Ref.get(updates)).toBe(0);
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
          Layer.provideMerge(layerDependencies),
        ),
      ),
    );
  }),
);

it("preferences cuts writing-style instructions at a whole grapheme", () => {
  const view = (customInstructions: string) =>
    EnvironmentHandlers.preferences({
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlWritingStyle: {
        ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
        customInstructions,
      },
    }).sourceControlWritingStyle;

  expect(view(`${"a".repeat(3999)}🇺🇸`)).toMatchObject({
    customInstructions: "a".repeat(3999),
    truncated: true,
  });
  expect(view(`${"a".repeat(3999)}ကါ`)).toMatchObject({
    customInstructions: "a".repeat(3999),
    truncated: true,
  });
});
