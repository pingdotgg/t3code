import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  SecretRef,
  ThreadId,
  type AppControlResult,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  type ServerSettings,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { compileResolvedKeybindingsConfig, DEFAULT_KEYBINDINGS } from "@t3tools/shared/keybindings";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as AppControl from "../../../appControl/AppControl.ts";
import * as Keybindings from "../../../keybindings.ts";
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
// Valid at the 256-character limit; a fully parenthesized re-encoding would exceed it.
const longWhen = Array.from({ length: 15 }, () => "terminalFocus").join(" && ");
const longRule = { key: "mod+alt+k", command: "terminal.toggle" as const, when: longWhen };
const keybindingsSnapshot = {
  keybindings: compileResolvedKeybindingsConfig([...DEFAULT_KEYBINDINGS, longRule]),
  issues: [],
};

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
    /** Counts keybinding writes and app commands that ran. */
    readonly writes?: Ref.Ref<number>;
    readonly appCommand?: Effect.Effect<AppControlResult, AppControl.AppControlNoWindowError>;
    /** Wraps each read of the caller thread's shell. */
    readonly callerShell?: (
      shell: OrchestrationV2ThreadShell | null,
    ) => Effect.Effect<OrchestrationV2ThreadShell | null>;
  } = {},
) => {
  const { writes, appCommand = Effect.succeed("ran"), callerShell } = overrides;
  const write = <A>(value: A) =>
    writes === undefined
      ? Effect.succeed(value)
      : Ref.update(writes, (count) => count + 1).pipe(Effect.as(value));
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
  const layerSupport = seedState.pipe(Layer.provideMerge(layerBase));
  const layerSecrets =
    overrides.consumeSecret === undefined
      ? layerSupport
      : Layer.effect(
          SecretRequests.SecretRequests,
          Effect.map(SecretRequests.SecretRequests, (real) =>
            SecretRequests.SecretRequests.of({
              ...real,
              consume: overrides.consumeSecret!,
            }),
          ),
        ).pipe(Layer.provideMerge(layerSupport));
  const layerThreads =
    callerShell === undefined
      ? layerSecrets
      : Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.map(ThreadManagement.ThreadManagementService, (real) =>
            ThreadManagement.ThreadManagementService.of({
              ...real,
              getThreadShell: (id) =>
                id === threadId
                  ? real.getThreadShell(id).pipe(Effect.flatMap(callerShell))
                  : real.getThreadShell(id),
            }),
          ),
        ).pipe(Layer.provideMerge(layerSecrets));
  const layerSignIn = Layer.merge(
    layerThreads,
    Layer.fresh(McpSignIn.layer).pipe(
      Layer.provide(McpSignInNotices.layer),
      Layer.provide(McpProviderSessions.layer),
      Layer.provide(layerThreads),
    ),
  );

  return McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerSignIn,
        Layer.effect(
          Keybindings.Keybindings,
          Effect.map(Keybindings.Keybindings, (real) =>
            Keybindings.Keybindings.of({
              ...real,
              getSnapshot: Effect.succeed(keybindingsSnapshot),
              upsertKeybindingRule: () => write(keybindingsSnapshot),
              removeKeybindingRule: () => write(keybindingsSnapshot),
            }),
          ),
        ).pipe(Layer.provide(Keybindings.layer), Layer.provide(layerSignIn)),
        Layer.effect(
          AppControl.AppControl,
          Effect.map(AppControl.AppControl, (real) =>
            AppControl.AppControl.of({
              ...real,
              run: () => appCommand.pipe(Effect.tap(() => write(undefined))),
            }),
          ),
        ).pipe(Layer.provide(AppControl.layer), Layer.provide(layerSignIn)),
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
        HostResources.layer.pipe(
          Layer.provide(NativeTelemetryClient.layerTest()),
          Layer.provide(layerSignIn),
        ),
      ),
    ),
  );
};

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

const call = (...[name, params]: Parameters<Effect.Success<typeof EnvironmentToolkit>["handle"]>) =>
  EnvironmentToolkit.pipe(
    Effect.flatMap((toolkit) =>
      toolkit.handle(name, params).pipe(Stream.unwrap, Stream.runCollect),
    ),
    Effect.map((results) => results.at(-1)?.result),
  );

const currentSettings = Effect.flatMap(
  Settings.ServerSettingsService,
  (settings) => settings.getSettings,
);

const unchangedSettings = (expected: ServerSettings) =>
  Effect.map(currentSettings, (current) => expect(current).toEqual(expected));

it.effect("refuses a settings update when the caller's turn ends while it waits", () =>
  Effect.gen(function* () {
    const checked = yield* Deferred.make<void>();
    const ended = yield* Ref.make(false);
    yield* Effect.gen(function* () {
      const before = yield* currentSettings;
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
      const update = yield* call("t3_environment_settings_update", {
        patch: { newWorktreesStartFromOrigin: true },
      }).pipe(Effect.forkChild);
      yield* Deferred.await(checked);
      yield* Ref.set(ended, true);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(holder);
      expect(yield* Fiber.join(update)).toMatchObject({ code: "parent_not_active" });
      yield* unchangedSettings(before);
    }).pipe(
      Effect.provide(
        layerEnvironment({
          callerShell: (shell) =>
            Deferred.succeed(checked, undefined).pipe(
              Effect.andThen(Ref.get(ended)),
              Effect.map((isEnded) =>
                isEnded && shell !== null ? { ...shell, activeRunId: null } : shell,
              ),
            ),
        }),
      ),
    );
  }),
);

it.effect("refuses settings and shortcuts agents may not or cannot write", () =>
  Effect.gen(function* () {
    const writes = yield* Ref.make(0);
    const cases = [
      [
        call("t3_environment_settings_update", { patch: { enableAgentDeviceAccess: true } }),
        "capability_denied",
      ],
      [
        call("t3_environment_settings_update", {
          patch: { projectSettingsOverrides: { [projectId]: { enableAgentDeviceAccess: true } } },
        }),
        "capability_denied",
      ],
      [
        call("t3_environment_settings_update", { patch: { requireConnectDeviceApproval: false } }),
        "capability_denied",
      ],
      [
        call("t3_environment_settings_update", { patch: { enablePreviewTunnel: true } }),
        "capability_denied",
      ],
      [call("t3_environment_settings_update", { patch: { deviceHosts: [] } }), "capability_denied"],
      ...[
        { agentFeedback: { mode: "auto" } },
        { workflowsEnabled: true },
        { threadGroupsEnabled: true },
        { disabledSkills: [] },
        { disabledAgentMcpServers: [] },
        { setAgentMcpServerOff: { name: "private", off: false } },
        { mcpGatewayEnabled: true },
        { projectSettingsOverrides: { [projectId]: { disabledSkills: { private: false } } } },
      ].map(
        (patch) =>
          [call("t3_environment_settings_update", { patch }), "capability_denied"] as const,
      ),
      [call("t3_environment_settings_update", { patch: { notASetting: true } }), "invalid_request"],
      [
        call("t3_environment_settings_update", { patch: { defaultTheme: "no-such-theme" } }),
        "invalid_request",
      ],
      [
        call("t3_environment_settings_update", { patch: { newWorktreesStartFromOrigin: "yes" } }),
        "invalid_request",
      ],
      [call("t3_environment_settings_update", { patch: {} }), "invalid_request"],
      [call("t3_environment_settings_read", { keys: ["notASetting"] }), "invalid_request"],
      [call("t3_keybinding_upsert", { key: "mod+k", command: "not.a.command" }), "invalid_request"],
      [
        call("t3_keybinding_upsert", { key: "mod+k+j", command: "terminal.toggle" }),
        "invalid_request",
      ],
      [
        call("t3_keybinding_remove", { key: "mod+k", command: "terminal.toggle" }),
        "invalid_request",
      ],
      [call("t3_app_command", { command: "not.a.command" }), "invalid_request"],
      [call("t3_app_command", { command: "composer.sendAlternate" }), "invalid_request"],
      [call("t3_app_command", { command: "thread.undo" }), "invalid_request"],
    ] as const;
    yield* Effect.gen(function* () {
      const before = yield* currentSettings;
      for (const [result, code] of cases) expect(yield* result).toMatchObject({ code });
      expect(yield* Ref.get(writes)).toBe(0);
      yield* unchangedSettings(before);
    }).pipe(
      Effect.provide(
        layerEnvironment({
          writes,
          settings: {
            requireConnectDeviceApproval: true,
            enablePreviewTunnel: false,
            disabledSkills: ["private"],
          },
        }),
      ),
    );
  }),
);

it.effect("names the tool for a setting the settings tool does not write", () =>
  Effect.gen(function* () {
    const theme = yield* call("t3_environment_settings_update", {
      patch: { defaultAppearance: "dark" },
    });
    expect(theme).toMatchObject({ code: "invalid_request" });
    expect((theme as { message: string }).message).toContain("t3_theme_set");
    const approval = yield* call("t3_environment_settings_update", {
      patch: {
        rememberCodexMcpToolApproval: {
          projectId,
          instanceId: "codex",
          server: "t3-code",
          tool: "x",
        },
      },
    });
    expect(approval).toMatchObject({ code: "invalid_request" });
    expect((approval as { message: string }).message).not.toContain("t3_theme_set");
  }).pipe(Effect.provide(layerEnvironment())),
);

it.effect("changes MCP servers only through t3_mcp_server_update", () => {
  const linear = {
    enabled: true,
    transport: {
      type: "http" as const,
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
    },
  };
  return Effect.gen(function* () {
    const before = yield* currentSettings;
    const refused = [
      {
        mcpServers: { linear: { ...linear, transport: { ...linear.transport, url: "https://x" } } },
      },
      { mcpServers: { linear: null } },
      { mcpServers: { docs: { enabled: true, transport: { type: "stdio", command: "docs" } } } },
      { removeProjectMcpServer: { projectId, name: "linear" } },
      { projectSettingsOverrides: { [projectId]: null } },
      // Replaces the project's entry whole, dropping its server.
      { projectSettingsOverrides: { [projectId]: { defaultAutoPull: true } } },
    ];
    for (const patch of refused)
      expect(yield* call("t3_environment_settings_update", { patch })).toMatchObject({
        code: "invalid_request",
      });
    yield* unchangedSettings(before);

    const read = (yield* call("t3_environment_settings_read", {
      keys: ["projectSettingsOverrides"],
    })) as { settings: { projectSettingsOverrides: Record<string, object> } };
    const entry = read.settings.projectSettingsOverrides[projectId];
    expect(entry).toMatchObject({
      mcpServers: { linear: { transport: { headers: [{ value: "", valueRedacted: true }] } } },
    });
    yield* call("t3_environment_settings_update", {
      patch: { projectSettingsOverrides: { [projectId]: { ...entry, defaultAutoPull: true } } },
    });
    expect((yield* currentSettings).projectSettingsOverrides[projectId]?.defaultAutoPull).toBe(
      true,
    );
  }).pipe(
    Effect.provide(
      layerEnvironment({
        settings: {
          mcpServers: { linear },
          projectSettingsOverrides: {
            [projectId]: { defaultAutoPull: false, mcpServers: { linear } },
          },
        },
      }),
    ),
  );
});

it.effect("lets agents give up browser and device access but not take back a denial", () =>
  Effect.gen(function* () {
    const before = yield* currentSettings;
    for (const entry of [null, {}])
      expect(
        yield* call("t3_environment_settings_update", {
          patch: { projectSettingsOverrides: { [projectId]: entry } },
        }),
      ).toMatchObject({ code: "capability_denied" });
    yield* unchangedSettings(before);
    yield* call("t3_environment_settings_update", { patch: { enableAgentBrowserAccess: false } });
    expect((yield* currentSettings).enableAgentBrowserAccess).toBe(false);
  }).pipe(
    Effect.provide(
      layerEnvironment({
        settings: {
          enableAgentBrowserAccess: true,
          projectSettingsOverrides: { [projectId]: { enableAgentBrowserAccess: false } },
        },
      }),
    ),
  ),
);

it.effect("lists every loaded shortcut in a form that writes back", () =>
  Effect.gen(function* () {
    const writes = yield* Ref.make(0);
    yield* Effect.gen(function* () {
      const read = yield* call("t3_keybindings_read", {});
      const listed = (read as { keybindings: ReadonlyArray<typeof longRule> }).keybindings;
      expect(listed.find((rule) => rule.key === longRule.key)).toEqual(longRule);
      expect(
        yield* call("t3_keybinding_upsert", { ...longRule, key: "mod+alt+j", replace: longRule }),
      ).toHaveProperty("keybindings");
      expect(
        yield* call("t3_keybinding_remove", {
          key: "MOD+SHIFT+B",
          command: "threadPanel.toggle",
          when: "!terminalFocus",
        }),
      ).toHaveProperty("keybindings");
      expect(yield* Ref.get(writes)).toBe(2);
    }).pipe(Effect.provide(layerEnvironment({ writes })));
  }),
);

it.effect("says when the user's window cannot run an app command", () =>
  Effect.gen(function* () {
    const cases = [
      [Effect.succeed<AppControlResult>("ran"), { ran: true }],
      [Effect.succeed<AppControlResult>("not-handled"), { code: "invalid_request" }],
      [Effect.succeed<AppControlResult>("other-environment"), { code: "invalid_request" }],
      [Effect.fail(new AppControl.AppControlNoWindowError()), { code: "orchestration_error" }],
    ] as const;
    for (const [appCommand, expected] of cases)
      expect(
        yield* call("t3_app_command", { command: "terminal.toggle" }).pipe(
          Effect.provide(layerEnvironment({ appCommand })),
        ),
      ).toMatchObject(expected);
  }),
);

it.effect("shows a thread from this environment in the user's window, and no other", () =>
  Effect.gen(function* () {
    const writes = yield* Ref.make(0);
    yield* Effect.gen(function* () {
      expect(yield* call("t3_app_navigate", { to: { page: "thread", threadId } })).toEqual({
        ran: true,
      });
      expect(
        yield* call("t3_app_navigate", {
          to: { page: "thread", threadId: ThreadId.make("thread:elsewhere") },
        }),
      ).toMatchObject({ code: "thread_not_found" });
      expect(yield* Ref.get(writes)).toBe(1);
    }).pipe(Effect.provide(layerEnvironment({ writes })));
  }),
);
