import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  SecretRef,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as References from "effect/References";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as NativeTelemetryClient from "../../../resourceTelemetry/NativeTelemetryClient.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpCallBudget from "../../McpCallBudget.ts";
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
    /** Wraps the real settings service's writes, to watch or stall them. */
    readonly updateSettings?: Settings.ServerSettingsService["Service"]["updateSettings"];
    readonly updateProjectMcpServer?: Settings.ServerSettingsService["Service"]["updateProjectMcpServer"];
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
  const layerSeeded = seedState.pipe(Layer.provideMerge(layerBase));
  const layerSupport =
    overrides.updateSettings === undefined && overrides.updateProjectMcpServer === undefined
      ? layerSeeded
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
        ).pipe(Layer.provideMerge(layerSeeded));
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
      revisions: expect.any(Object),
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
      revisions: expect.any(Object),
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

it.effect("t3_mcp_server_update sets how a command server starts, in its own scope", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const update = Effect.fnUntraced(function* (input: {
      readonly projectId?: typeof projectId;
      readonly server: { readonly command: string; readonly eager?: boolean };
    }) {
      const result = yield* toolkit
        .handle("t3_mcp_server_update", { name: "watcher", ...input })
        .pipe(Stream.unwrap, Stream.runCollect);
      return result.at(-1)?.result;
    });
    expect(yield* update({ server: { command: "watch", eager: true } })).toMatchObject({
      servers: { watcher: { command: "watch", eager: true } },
    });
    yield* update({ projectId, server: { command: "own", eager: false } });
    // Left out, the project's choice stays.
    yield* update({ projectId, server: { command: "own-2" } });
    const saved = yield* settings.getSettings;
    expect(saved.eagerMcpServers).toEqual(["watcher"]);
    expect(saved.projectSettingsOverrides[projectId]?.mcpServers?.watcher).toMatchObject({
      transport: { command: "own-2" },
      eager: false,
    });
  }).pipe(Effect.provide(layerEnvironment())),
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

it.live("every config call leaves one audit log line without its arguments", () => {
  const lines: Array<{ message: unknown; annotations: Record<string, unknown> }> = [];
  const logger = Logger.make(({ message, fiber }) => {
    lines.push({ message, annotations: { ...fiber.getRef(References.CurrentLogAnnotations) } });
  });
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    yield* toolkit
      .handle("t3_environment_preferences_update", {
        sourceControlWritingStyle: {
          ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
          customInstructions: "private-instructions",
        },
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    yield* toolkit
      .handle("t3_mcp_server_update", { name: "docs", server: { url: "https://x", command: "y" } })
      .pipe(Stream.unwrap, Stream.runCollect);
    yield* toolkit.handle("t3_environment_read", {}).pipe(Stream.unwrap, Stream.runCollect);

    const audits = lines.filter(({ message }) => JSON.stringify(message).includes("audited call"));
    expect(audits.map(({ annotations }) => annotations)).toEqual([
      expect.objectContaining({
        "mcp.tool": "t3_environment_preferences_update",
        "mcp.caller": "thread",
        "mcp.environmentId": environmentId,
        "mcp.threadId": threadId,
        "mcp.outcome": "ok",
      }),
      expect.objectContaining({
        "mcp.tool": "t3_mcp_server_update",
        "mcp.outcome": "error",
        "mcp.errorCode": "invalid_request",
      }),
      expect.objectContaining({ "mcp.tool": "t3_environment_read", "mcp.outcome": "ok" }),
    ]);
    expect(typeof audits[0]?.annotations["mcp.durationMs"]).toBe("number");
    expect(JSON.stringify(audits)).not.toContain("private-instructions");
  }).pipe(
    Effect.provide(
      layerEnvironment({
        updateSettings: () => Effect.succeed(DEFAULT_SERVER_SETTINGS),
      }).pipe(Layer.merge(Logger.layer([logger], { mergeWithExisting: false }))),
    ),
  );
});

it.live("a caller over its call budget is refused and told when to retry", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const read = toolkit.handle("t3_environment_read", {}).pipe(Stream.unwrap, Stream.runCollect);
    expect((yield* read).at(-1)?.isFailure).toBe(false);
    expect((yield* read).at(-1)?.isFailure).toBe(false);
    expect((yield* read).at(-1)?.result).toMatchObject({
      code: "rate_limited",
      message: expect.stringMatching(/Retry in (60|59)s\.$/),
    });
  }).pipe(
    Effect.provide(
      layerEnvironment().pipe(
        Layer.merge(Layer.succeed(McpCallBudget.McpCallBudget, McpCallBudget.makeCallBudget(2))),
      ),
    ),
  ),
);

it.effect("a config write that hangs is stopped and says to read before retrying", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const call = yield* toolkit
      .handle("t3_environment_preferences_update", { enableProviderUpdateChecks: false })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.forkChild);
    yield* TestClock.adjust("2 minutes");
    const result = yield* Fiber.join(call);
    expect(result.at(-1)?.result).toMatchObject({
      code: "timed_out",
      message: expect.stringContaining("Read the current state"),
    });
  }).pipe(
    Effect.provide(
      layerEnvironment({
        updateSettings: () => Effect.never,
      }),
    ),
  ),
);

it.live("a stale expectedRevision saves nothing and returns the current revision", () => {
  let saves = 0;
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const read = yield* toolkit
      .handle("t3_environment_read", {})
      .pipe(Stream.unwrap, Stream.runCollect);
    const { revision } = (read.at(-1)!.result as { preferences: { revision: string } }).preferences;
    const stale = yield* toolkit
      .handle("t3_environment_preferences_update", {
        enableProviderUpdateChecks: false,
        expectedRevision: "00000000",
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(stale.at(-1)?.result).toMatchObject({
      code: "revision_conflict",
      message: expect.stringContaining(`expectedRevision ${revision}`),
    });
    expect(saves).toBe(0);
    const fresh = yield* toolkit
      .handle("t3_environment_preferences_update", {
        enableProviderUpdateChecks: false,
        expectedRevision: revision,
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(fresh.at(-1)?.isFailure).toBe(false);
    expect(saves).toBe(1);

    const staleServer = yield* toolkit
      .handle("t3_mcp_server_update", { name: "linear", server: null, expectedRevision: "x" })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(staleServer.at(-1)?.result).toMatchObject({ code: "revision_conflict" });
  }).pipe(
    Effect.provide(
      layerEnvironment({
        updateSettings: () =>
          Effect.sync(() => (saves += 1)).pipe(Effect.as(DEFAULT_SERVER_SETTINGS)),
      }),
    ),
  );
});

it.effect("an MCP server url must be http(s), with ${VAR} parts left to expand later", () => {
  const saved: Array<string> = [];
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const save = (url: string) =>
      toolkit
        .handle("t3_mcp_server_update", { name: "docs", server: { url } })
        .pipe(Stream.unwrap, Stream.runCollect);
    for (const url of ["docs.example/mcp", "ftp://docs.example/mcp", "https://exa mple.com"]) {
      expect((yield* save(url)).at(-1)?.result, url).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("http"),
      });
    }
    for (const url of ["https://${DOCS_HOST}/mcp", "${DOCS_URL}", "http://localhost:3845/mcp"]) {
      expect((yield* save(url)).at(-1)?.isFailure, url).toBe(false);
    }
    expect(saved).toHaveLength(3);
  }).pipe(
    Effect.provide(
      layerEnvironment({
        updateSettings: (patch) =>
          Effect.sync(() => saved.push(JSON.stringify(patch))).pipe(
            Effect.as(DEFAULT_SERVER_SETTINGS),
          ),
      }),
    ),
  );
});

it.effect("a config refusal names the tool that shows what exists", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const missingProject = yield* toolkit
      .handle("t3_mcp_servers_read", { projectId: ProjectId.make("project:missing") })
      .pipe(Stream.unwrap, Stream.runCollect);
    const missingServer = yield* toolkit
      .handle("t3_mcp_server_update", { projectId, name: "nope", server: { enabled: false } })
      .pipe(Stream.unwrap, Stream.runCollect);
    const missingSecret = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "docs",
        server: { url: "https://docs.example/mcp", headers: { Authorization: { stored: true } } },
      })
      .pipe(Stream.unwrap, Stream.runCollect);

    expect(missingProject.at(-1)?.result).toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining("t3_project_list"),
    });
    expect(missingServer.at(-1)?.result).toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining("t3_mcp_servers_read"),
    });
    expect(missingSecret.at(-1)?.result).toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining("request_secret"),
    });
  }).pipe(
    Effect.provide(
      layerEnvironment({
        updateSettings: () => Effect.die("must not save"),
        updateProjectMcpServer: () => Effect.die("must not save"),
      }),
    ),
  ),
);
