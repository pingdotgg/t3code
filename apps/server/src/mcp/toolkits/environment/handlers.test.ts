import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  CALM_HOST_PRESSURE,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  SecretRef,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  type ServerSettings,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as NativeTelemetryClient from "../../../resourceTelemetry/NativeTelemetryClient.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpSignInNotices from "../../McpSignInNotices.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as EnvironmentHandlers from "./handlers.ts";
import { EnvironmentToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:preferences");
const threadId = ThreadId.make("thread:preferences");
const projectId = ProjectId.make("project:preferences");
const runId = RunId.make("run:preferences");

const seedState = Layer.effectDiscard(
  Effect.gen(function* () {
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    yield* projectStore.apply({
      sequence: 1,
      eventId: EventId.make("seed:project:preferences"),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: "2026-10-18T00:00:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "Preferences",
        workspaceRoot: "/workspace/preferences",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-10-18T00:00:00.000Z",
        updatedAt: "2026-10-18T00:00:00.000Z",
      },
    });
    const eventSink = yield* EventSink.EventSinkV2;
    const shell = { ...liveThreadShell(threadId), projectId };
    const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
      {
        id: EventId.make("seed:thread:preferences"),
        type: "thread.created",
        threadId,
        occurredAt: DateTime.makeUnsafe(0),
        payload: idleThreadProjection(shell).thread,
      },
      {
        id: EventId.make("seed:run:preferences"),
        type: "run.created",
        threadId,
        runId,
        occurredAt: DateTime.makeUnsafe(0),
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId: ProviderInstanceId.make("codex"),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          providerThreadId: null,
          userMessageId: MessageId.make("msg:preferences:1"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "running",
          requestedAt: DateTime.makeUnsafe(0),
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
    ];
    yield* eventSink.write({ events });
  }),
);

const layerEnvironment = (
  overrides: {
    readonly consumeSecret?: SecretRequests.SecretRequests["Service"]["consume"];
    readonly settings?: Partial<ServerSettings>;
    readonly getThreadShell?: ThreadManagement.ThreadManagementService["Service"]["getThreadShell"];
    readonly updateSettings?: Settings.ServerSettingsService["Service"]["updateSettings"];
    readonly updateProjectMcpServer?: Settings.ServerSettingsService["Service"]["updateProjectMcpServer"];
    readonly hostRead?: HostResources.HostResources["Service"]["read"];
    readonly hostReadPressure?: HostResources.HostResources["Service"]["readPressure"];
  } = {},
) => {
  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-mcp-environment-",
    name: "mcp-environment",
    environmentDescriptor: {
      environmentId,
      label: "Test",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    },
    ...(overrides.settings === undefined ? {} : { settings: overrides.settings }),
  });
  const layerSeed = seedState.pipe(Layer.provideMerge(layerBase));
  const layerThreads =
    overrides.getThreadShell === undefined
      ? layerSeed
      : Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.map(ThreadManagement.ThreadManagementService, (real) =>
            ThreadManagement.ThreadManagementService.of({
              ...real,
              getThreadShell: overrides.getThreadShell!,
            }),
          ),
        ).pipe(Layer.provideMerge(layerSeed));
  const layerSettings =
    overrides.updateSettings === undefined && overrides.updateProjectMcpServer === undefined
      ? layerThreads
      : Layer.effect(
          Settings.ServerSettingsService,
          Effect.map(Settings.ServerSettingsService, (real) =>
            Settings.ServerSettingsService.of({
              ...real,
              ...(overrides.updateSettings === undefined
                ? {}
                : { updateSettings: overrides.updateSettings }),
              ...(overrides.updateProjectMcpServer === undefined
                ? {}
                : { updateProjectMcpServer: overrides.updateProjectMcpServer }),
            }),
          ),
        ).pipe(Layer.provideMerge(layerThreads));
  const layerSecrets =
    overrides.consumeSecret === undefined
      ? layerSettings
      : Layer.effect(
          SecretRequests.SecretRequests,
          Effect.map(SecretRequests.SecretRequests, (real) =>
            SecretRequests.SecretRequests.of({
              ...real,
              consume: overrides.consumeSecret!,
            }),
          ),
        ).pipe(Layer.provideMerge(layerSettings));
  const layerSignIn = Layer.merge(
    layerSecrets,
    Layer.fresh(McpSignIn.layer).pipe(
      Layer.provide(McpSignInNotices.layer),
      Layer.provide(McpProviderSessions.layer),
      Layer.provide(layerSecrets),
    ),
  );

  return McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerSignIn,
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
        (overrides.hostRead === undefined && overrides.hostReadPressure === undefined
          ? HostResources.layer
          : Layer.effect(
              HostResources.HostResources,
              Effect.map(HostResources.HostResources, (real) =>
                HostResources.HostResources.of({
                  ...real,
                  ...(overrides.hostRead === undefined ? {} : { read: overrides.hostRead }),
                  ...(overrides.hostReadPressure === undefined
                    ? {}
                    : { readPressure: overrides.hostReadPressure }),
                }),
              ),
            ).pipe(Layer.provide(HostResources.layer))
        ).pipe(Layer.provide(NativeTelemetryClient.layerTest()), Layer.provide(layerSignIn)),
      ),
    ),
  );
};

it.effect("refuses a preferences update when the caller's turn ends while it waits", () =>
  Effect.gen(function* () {
    const caller = yield* Ref.make<OrchestrationV2ThreadShell>(liveThreadShell(threadId));
    const updates = yield* Ref.make(0);
    const checked = yield* Deferred.make<void>();
    const layerDependencies = layerEnvironment({
      getThreadShell: () =>
        Ref.get(caller).pipe(Effect.tap(() => Deferred.succeed(checked, undefined))),
      updateSettings: () =>
        Ref.update(updates, (count) => count + 1).pipe(Effect.as(DEFAULT_SERVER_SETTINGS)),
    });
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
    }).pipe(Effect.provide(layerDependencies));
  }),
);

it.effect("t3_environment_read tells agents how loaded the machine is", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("t3_environment_read", {})
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(result.at(-1)?.result).toMatchObject({
      machine: {
        pressure: { memory: "severe", cpu: "elevated", io: "none", disk: "none" },
        cpuCount: 16,
        cpuUsedPercent: 93,
        memoryAvailableGb: 3.3,
        memoryTotalGb: 64,
        diskFreeGb: 812,
      },
    });
  }).pipe(
    Effect.provide(
      layerEnvironment({
        getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
        hostRead: Effect.succeed({
          sampledAt: 0,
          cpuUtilization: 0.934,
          cpuCount: 16,
          availableMemoryBytes: 3.26e9,
          totalMemoryBytes: 64e9,
          diskFreeBytes: 812e9,
          diskTotalBytes: 2e12,
        }),
        hostReadPressure: Effect.succeed({
          ...CALM_HOST_PRESSURE,
          memory: "severe",
          cpu: "elevated",
        }),
      }),
    ),
  ),
);

it("keeps agent feedback out of the preferences agents read and write", () => {
  const legacySettings = { ...DEFAULT_SERVER_SETTINGS, agentFeedback: { mode: "auto" } };
  expect(EnvironmentHandlers.preferences(legacySettings)).not.toHaveProperty("agentFeedback");
  expect(
    Object.keys(EnvironmentToolkit.tools.t3_environment_preferences_update.parametersSchema.fields),
  ).not.toContain("agentFeedback");
});

it.effect("t3_mcp_server_update saves a secretRef as a secret and never shows it back", () => {
  const ref = SecretRef.make("secret-ref:linear");
  const clientRef = SecretRef.make("secret-ref:linear-client");
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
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
    const saved = yield* settings.getSettings;
    expect(saved.mcpServers).toEqual({
      linear: {
        enabled: true,
        transport: {
          type: "http",
          url: "https://mcp.linear.app/mcp",
          headers: [
            { name: "Authorization", value: "Bearer lin-secret", sensitive: true },
            { name: "X-Team", value: "${LINEAR_TEAM}", sensitive: false },
          ],
          oauth: {
            clientId: "lin-client",
            clientSecret: { value: "client-secret", sensitive: true },
          },
        },
      },
    });
  }).pipe(
    Effect.provide(
      layerEnvironment({
        consumeSecret: (input) =>
          input.ref === ref
            ? Effect.succeed("lin-secret")
            : input.ref === clientRef
              ? Effect.succeed("client-secret")
              : Effect.die("unexpected secretRef"),
      }),
    ),
  );
});

it.effect("t3_mcp_server_update refuses to keep a secret across a change of transport", () => {
  const existing = {
    enabled: true,
    transport: {
      type: "http" as const,
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
    },
  };
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "linear",
        server: { command: "linear-mcp", env: { Authorization: { stored: true } } },
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(result.at(-1)?.result).toMatchObject({ code: "invalid_request" });
    expect((yield* settings.getSettings).mcpServers.linear).toEqual(existing);
  }).pipe(
    Effect.provide(
      layerEnvironment({
        settings: {
          mcpServers: { linear: existing },
        },
      }),
    ),
  );
});

it.effect("t3_mcp_server_update with projectId switches the environment's server there", () => {
  const linear = {
    enabled: true,
    transport: {
      type: "http" as const,
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
    },
  };
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", { projectId, name: "docs", server: { enabled: false } })
      .pipe(Stream.unwrap, Stream.runCollect);

    const saved = yield* settings.getSettings;
    expect(saved.projectSettingsOverrides[projectId]?.mcpServers).toEqual({
      linear,
      docs: { enabled: false },
    });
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
      layerEnvironment({
        settings: {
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
      }),
    ),
  );
});

it.effect("t3_mcp_servers_read hides mt-sso-mcp when Meituan integration is off", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("t3_mcp_servers_read", {})
      .pipe(Stream.unwrap, Stream.runCollect);
    const view = result.at(-1)?.result as {
      readonly servers: Record<string, unknown>;
    };
    expect(Object.hasOwn(view.servers, "mt-sso-mcp")).toBe(false);
    expect(view.servers).toEqual({
      docs: {
        enabled: true,
        command: "docs-mcp",
        args: [],
        env: {},
      },
    });
  }).pipe(
    Effect.provide(
      layerEnvironment({
        getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          meituanIntegrationEnabled: false,
          mcpServers: {
            docs: {
              enabled: true,
              transport: { type: "stdio", command: "docs-mcp", args: [], env: [] },
            },
          },
        },
      }),
    ),
  ),
);

it.effect("t3_mcp_servers_read includes mt-sso-mcp without persisting it when enabled", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("t3_mcp_servers_read", {})
      .pipe(Stream.unwrap, Stream.runCollect);
    const view = result.at(-1)?.result as {
      readonly servers: Record<
        string,
        {
          readonly enabled: boolean;
          readonly command?: string;
          readonly args?: string[];
          readonly env?: Record<string, string>;
        }
      >;
    };
    expect(view.servers["mt-sso-mcp"]).toMatchObject({
      enabled: true,
      command: expect.any(String),
      env: { ELECTRON_RUN_AS_NODE: "1" },
    });
    expect(view.servers["mt-sso-mcp"]?.args).toContain("mt-sso-mcp");
    expect(Object.hasOwn(view.servers, "docs")).toBe(false);
  }).pipe(
    Effect.provide(
      layerEnvironment({
        getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          meituanIntegrationEnabled: true,
        },
      }),
    ),
  ),
);

it.effect("t3_mcp_server_update returns the built-in mt-sso-mcp view when enabled", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "docs",
        server: { command: "docs-mcp", args: [], env: {} },
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    const view = result.at(-1)?.result as {
      readonly servers: Record<
        string,
        {
          readonly enabled: boolean;
          readonly command?: string;
          readonly args?: string[];
          readonly env?: Record<string, string>;
        }
      >;
    };
    expect(view.servers["mt-sso-mcp"]).toMatchObject({
      enabled: true,
      command: expect.any(String),
      env: { ELECTRON_RUN_AS_NODE: "1" },
    });
    expect(view.servers["mt-sso-mcp"]?.args).toContain("mt-sso-mcp");
    expect(view.servers.docs).toMatchObject({ enabled: true, command: "docs-mcp" });
  }).pipe(
    Effect.provide(
      layerEnvironment({
        getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          meituanIntegrationEnabled: true,
        },
        updateSettings: () =>
          Effect.succeed({
            ...DEFAULT_SERVER_SETTINGS,
            meituanIntegrationEnabled: true,
            mcpServers: {
              docs: {
                enabled: true,
                transport: { type: "stdio", command: "docs-mcp", args: [], env: [] },
              },
            },
          }),
      }),
    ),
  ),
);

it.effect("t3_mcp_server_update with projectId can switch the built-in mt-sso-mcp off", () => {
  let saved: unknown;
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        projectId,
        name: "mt-sso-mcp",
        server: { enabled: false },
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(saved).toEqual([projectId, "mt-sso-mcp", { enabled: false }]);
    expect(result.at(-1)?.result).toMatchObject({
      servers: { "mt-sso-mcp": { enabled: false } },
    });
  }).pipe(
    Effect.provide(
      layerEnvironment({
        getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          meituanIntegrationEnabled: true,
        },
        updateProjectMcpServer: (id, name, server) =>
          Effect.sync(() => {
            saved = [id, name, server];
            return {
              ...DEFAULT_SERVER_SETTINGS,
              meituanIntegrationEnabled: true,
              projectSettingsOverrides: {
                [id]: { mcpServers: { [name]: server! } },
              },
            };
          }),
      }),
    ),
  );
});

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
