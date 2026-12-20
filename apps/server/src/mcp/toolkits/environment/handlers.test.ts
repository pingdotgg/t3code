import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  EventId,
  McpServerName,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  SecretRef,
  syncedItemEntryKey,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type ServerSettings,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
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
    readonly settingsSync?: boolean;
    readonly settingsSyncItems?: boolean;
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
      capabilities: {
        repositoryIdentity: false,
        settingsSync: overrides.settingsSync === true,
        settingsSyncItems: overrides.settingsSyncItems === true,
      },
    },
    ...(overrides.settings === undefined ? {} : { settings: overrides.settings }),
  });
  const layerSupport = seedState.pipe(Layer.provideMerge(layerBase));
  const layerPreferences = overrides.settingsSync
    ? Settings.layer.pipe(
        Layer.provide(
          Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(environmentId),
          }),
        ),
        Layer.provideMerge(layerSupport),
      )
    : layerSupport;
  const layerSecrets =
    overrides.consumeSecret === undefined
      ? layerPreferences
      : Layer.effect(
          SecretRequests.SecretRequests,
          Effect.map(SecretRequests.SecretRequests, (real) =>
            SecretRequests.SecretRequests.of({
              ...real,
              consume: overrides.consumeSecret!,
            }),
          ),
        ).pipe(Layer.provideMerge(layerPreferences));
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
        HostResources.layer.pipe(
          Layer.provide(NativeTelemetryClient.layerTest()),
          Layer.provide(layerSignIn),
        ),
      ),
    ),
  );
};

it.effect("rejoins only the requested preference and keeps ordinary agent edits on this host", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const update = (input: Readonly<Record<string, Schema.Json>>) =>
      toolkit.handle("t3_environment_preferences_update", input).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((rows) => rows.at(-1)?.result),
      );
    expect(yield* update({ syncSettingsEnabled: true })).toMatchObject({
      settingsSync: { enabled: true, localOverrides: [], deferredKeys: [] },
    });
    yield* settings.updateSettings({
      defaultThreadEnvMode: "local",
      newWorktreesStartFromOrigin: true,
    });
    expect(
      yield* update({ defaultThreadEnvMode: "worktree", newWorktreesStartFromOrigin: false }),
    ).toMatchObject({
      settingsSync: {
        enabled: true,
        localOverrides: ["defaultThreadEnvMode", "newWorktreesStartFromOrigin"],
        deferredKeys: [],
      },
    });
    expect(
      yield* update({
        newWorktreesStartFromOrigin: false,
        rejoinKeys: ["newWorktreesStartFromOrigin"],
      }),
    ).toMatchObject({ code: "invalid_request" });
    expect(
      yield* update({
        defaultThreadEnvMode: "worktree",
        rejoinKeys: ["newWorktreesStartFromOrigin"],
      }),
    ).toMatchObject({
      defaultThreadEnvMode: "worktree",
      newWorktreesStartFromOrigin: true,
      settingsSync: { enabled: true, localOverrides: ["defaultThreadEnvMode"], deferredKeys: [] },
    });
    expect((yield* settings.getSettings).syncedSettings.defaultThreadEnvMode?.value).toBe("local");
  }).pipe(Effect.provide(layerEnvironment({ settingsSync: true }))),
);

it.effect("changes one item's sharing without disclosing its contents or activating it", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const name = McpServerName.make("docs");
    const key = syncedItemEntryKey("mcpServers", name);
    const sync = (action: string, itemId?: string) =>
      toolkit
        .handle("t3_environment_item_sync", {
          collection: "mcpServers",
          action,
          ...(itemId === undefined ? {} : { itemId }),
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((rows) => rows.at(-1)?.result),
        );
    yield* settings.updateSettings({
      mcpServers: {
        [name]: {
          enabled: false,
          transport: { type: "http", url: "https://example.invalid/private", headers: [] },
        },
      },
    });
    expect(yield* sync("share", name)).toMatchObject({ code: "invalid_request" });
    yield* settings.updateSettings({ syncSettingsEnabled: true });
    const status = (shared: boolean, localOverride: boolean) => ({
      items: [{ itemId: name, shared, localOverride, managed: false }],
    });
    expect(yield* sync("list")).toEqual(status(false, false));
    expect(yield* sync("share")).toMatchObject({ code: "invalid_request" });
    expect(yield* sync("share", name)).toEqual(status(true, false));
    const shared = yield* settings.getSettings;
    expect(yield* sync("keepLocal", name)).toEqual(status(true, true));
    expect(yield* sync("share", name)).toMatchObject({ code: "invalid_request" });
    expect((yield* settings.getSettings).syncedSettings[key]).toEqual(shared.syncedSettings[key]);
    expect(yield* sync("rejoin", name)).toEqual(status(true, false));
    expect(yield* sync("stop", name)).toEqual(status(false, false));
    const stopped = yield* settings.getSettings;
    expect(stopped.syncedSettings[key]?.cleared).toBe(true);
    expect(stopped.mcpServers[name]).toEqual(shared.mcpServers[name]);
    expect(stopped.mcpServers[name]?.enabled).toBe(false);
  }).pipe(Effect.provide(layerEnvironment({ settingsSync: true, settingsSyncItems: true }))),
);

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
