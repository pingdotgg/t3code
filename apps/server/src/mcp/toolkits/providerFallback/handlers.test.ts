import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ServerCommand,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ProviderConsumeResetCreditResult,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_PROVIDER_FALLBACK_POLICY, type ServerSettings } from "@t3tools/contracts/settings";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import {
  makeRun,
  makeTurnItem,
  runEvent,
  threadCreatedEvent,
} from "../../../../testkit/PersistenceFixtures.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderInstanceRegistry from "../../../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as Settings from "../../../serverSettings.ts";
import * as UsageLimitSources from "../../../usage/UsageLimitSources.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";

const EPOCH = DateTime.makeUnsafe("2026-10-18T00:00:00.000Z");
const environmentId = EnvironmentId.make("environment:fallback-test");
const otherEnvironmentId = EnvironmentId.make("environment:other");
const projectId = ProjectId.make("project:fallback-test");
const parentThreadId = ThreadId.make("thread:fallback-parent");
const parentRunId = RunId.make("run:fallback-parent");
const childThreadId = ThreadId.make("thread:fallback-child");
const childRunId = RunId.make("run:fallback-child-1");
const childTaskId = NodeId.make("node:fallback-task-1");
const codexId = ProviderInstanceId.make("codex");
const claudeId = ProviderInstanceId.make("claudeAgent");
const disabledId = ProviderInstanceId.make("grok");
const sourceId = UsageLimitSourceId.make("hub-1");

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "fallback-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "fallback-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const threadScope = (
  overrides: Partial<McpInvocationContext.McpInvocationScope> = {},
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: "provider:fallback-parent",
  thread: {
    threadId: parentThreadId,
    providerSessionId: "provider:fallback-parent",
    providerInstanceId: codexId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  ...overrides,
});

const clientScope = (
  access: McpInvocationContext.McpClientCaller["access"],
  options: { readonly linked?: boolean; readonly environmentId?: EnvironmentId } = {},
): McpInvocationContext.McpInvocationScope => ({
  environmentId: options.environmentId ?? environmentId,
  requestNamespace: "client:fallback",
  thread: undefined,
  client: {
    sessionId: "client-session-1",
    label: "Test Client",
    access,
    ...(options.linked ? { linked: true } : {}),
  },
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});

const parseResult = (result: McpSchema.CallToolResult): unknown => {
  if (result.structuredContent !== undefined) return result.structuredContent;
  const first = result.content[0];
  return first?.type === "text" ? JSON.parse(first.text) : undefined;
};

const sampleProviders: ReadonlyArray<ServerProvider> = [
  {
    instanceId: codexId,
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: {
      status: "authenticated",
      email: "secret-codex@example.com",
      profileId: "prof-secret-123",
      workspaceId: "ws-secret-456",
      endpoint: "https://internal-hub.local:8317",
    },
    checkedAt: "2026-10-18T00:00:00.000Z",
    slashCommands: [],
    skills: [],
    models: [
      {
        slug: "gpt-6.1-sol",
        name: "GPT-6.1 Sol",
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: "reasoningEffort",
              label: "Reasoning",
              type: "select",
              role: "reasoning",
              options: [
                { id: "low", label: "Low" },
                { id: "high", label: "High" },
              ],
              currentValue: "high",
            },
          ],
        },
      },
    ],
    usageLimits: {
      checkedAt: "2026-10-18T00:00:00.000Z",
      credentialFingerprint: "fp-secret-codex-token-hash",
      windows: [
        {
          id: "primary",
          kind: "session",
          label: "5-hour",
          usedPercent: 85,
          resetsAt: "2026-10-18T05:00:00.000Z",
        },
      ],
    },
  },
  {
    instanceId: claudeId,
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude",
    enabled: true,
    installed: true,
    version: "2.0.0",
    status: "ready",
    auth: {
      status: "authenticated",
      email: "secret-claude@example.com",
    },
    checkedAt: "2026-10-18T00:00:00.000Z",
    slashCommands: [],
    skills: [],
    models: [
      {
        slug: "claude-opus-5-5",
        name: "Claude Opus 5.5",
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: "effort",
              label: "Effort",
              type: "select",
              role: "reasoning",
              options: [
                { id: "medium", label: "Medium" },
                { id: "high", label: "High" },
              ],
              currentValue: "high",
            },
          ],
        },
      },
    ],
    usageLimits: {
      checkedAt: "2026-10-18T00:00:00.000Z",
      credentialFingerprint: "fp-secret-claude-token-hash",
      windows: [
        {
          id: "five_hour",
          kind: "session",
          label: "5-hour",
          usedPercent: 100,
          resetsAt: "2026-10-18T03:00:00.000Z",
        },
      ],
      resetCredits: {
        availableCount: 2,
        nextCreditId: "grant-5h-1",
        nextExpiresAt: "2026-11-01T00:00:00.000Z",
        options: [
          {
            creditId: "grant-5h-1",
            label: "5-hour reset",
            description: "Refills your 5-hour limit.",
            availableCount: 1,
            expiresAt: "2026-11-01T00:00:00.000Z",
          },
          {
            creditId: "grant-weekly-1",
            label: "Weekly reset",
            description: "Refills your weekly limit.",
            availableCount: 1,
          },
        ],
      },
    },
  },
  {
    instanceId: disabledId,
    driver: ProviderDriverKind.make("grok"),
    displayName: "Grok",
    enabled: false,
    installed: true,
    version: "1.0.0",
    status: "disabled",
    auth: { status: "unknown" },
    checkedAt: "2026-10-18T00:00:00.000Z",
    slashCommands: [],
    skills: [],
    models: [{ slug: "grok-4.7", name: "Grok 4.7", isCustom: false, capabilities: null }],
  },
];

const sampleSources: ReadonlyArray<UsageLimitSourceSnapshot> = [
  {
    id: sourceId,
    kind: "cliproxy",
    label: "Team Hub",
    origin: "https://internal-hub.local:8317",
    endpoint: "https://internal-hub.local:8317/v1",
    checkedAt: "2026-10-18T00:00:00.000Z",
    accounts: [
      {
        id: "acct-1",
        driver: ProviderDriverKind.make("codex"),
        email: "private-hub-user@example.com",
        plan: "pro",
        workspaceId: "hub-ws-secret-999",
        models: ["gpt-6.1-sol"],
        usageLimits: {
          checkedAt: "2026-10-18T00:00:00.000Z",
          credentialFingerprint: "fp-secret-hub-hash",
          windows: [
            {
              id: "primary",
              kind: "session",
              label: "5-hour",
              usedPercent: 92,
              resetsAt: "2026-10-18T04:00:00.000Z",
            },
          ],
          resetCredits: {
            availableCount: 1,
            nextCreditId: "hub-credit-42",
            nextExpiresAt: "2026-12-01T00:00:00.000Z",
          },
        },
      },
    ],
  },
];

interface HarnessOptions {
  readonly settings?: Partial<ServerSettings>;
  readonly managedPolicy?: ManagedPolicySummary;
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly sources?: ReadonlyArray<UsageLimitSourceSnapshot>;
  readonly parentShell?: Partial<OrchestrationV2ThreadShell>;
  readonly seedEvents?: ReadonlyArray<OrchestrationV2DomainEvent>;
  readonly onRefreshProviders?: () => void;
  readonly onRefreshSources?: () => void;
  readonly onConsumeInstanceCredit?: (
    instanceId: ProviderInstanceId,
    creditId: string | undefined,
  ) => Effect.Effect<ProviderConsumeResetCreditResult["outcome"]>;
  readonly onConsumeSourceCredit?: (input: {
    readonly sourceId: UsageLimitSourceId;
    readonly accountId: string;
    readonly creditId: string;
  }) => Effect.Effect<ProviderConsumeResetCreditResult>;
  readonly onDispatch?: (
    command: OrchestrationV2ServerCommand,
    real: ThreadManagement.ThreadManagementService["Service"]["dispatch"],
  ) => ReturnType<ThreadManagement.ThreadManagementService["Service"]["dispatch"]>;
}

const makeHarness = (options: HarnessOptions = {}) => {
  const providers = options.providers ?? sampleProviders;
  const sources = options.sources ?? sampleSources;

  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-mcp-provider-fallback-",
    name: "mcp-provider-fallback",
    environmentDescriptor: {
      environmentId,
      label: "Test Host",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    },
    ...(options.settings === undefined ? {} : { settings: options.settings }),
  });

  const layerSettingsOverride =
    options.managedPolicy === undefined
      ? Layer.empty
      : Layer.effect(
          Settings.ServerSettingsService,
          Effect.map(Settings.ServerSettingsService, (real) =>
            Settings.ServerSettingsService.of({
              ...real,
              managedPolicy: options.managedPolicy!,
            }),
          ),
        ).pipe(Layer.provide(layerBase));

  const layerProviders = Layer.succeed(
    ProviderRegistry.ProviderRegistry,
    ProviderRegistry.ProviderRegistry.of({
      getProviders: Effect.succeed(providers),
      preloadAdapter: () => Effect.void,
      refresh: () => Effect.succeed(providers),
      refreshInstance: () => Effect.succeed(providers),
      reloadSecretsAndRefresh: () => Effect.succeed(providers),
      rebuildMissingAndRefresh: Effect.succeed(providers),
      applySecretAndRefresh: () => Effect.succeed(providers),
      prepareUpdate: () => Effect.void,
      refreshAfterUpdate: () => Effect.succeed(providers),
      refreshWorkspaceSnapshot: () => Effect.succeed(providers),
      rescanWorkspace: () => Effect.void,
      runtimeModeLimits: () => Effect.succeed([]),
      invalidateModelCaches: () => Effect.void,
      refreshModelCatalog: Effect.void,
      refreshUsageLimits: () =>
        Effect.sync(() => {
          options.onRefreshProviders?.();
        }),
      getProviderMaintenanceCapabilitiesForInstance: () => Effect.die("unused"),
      setProviderMaintenanceActionState: () => Effect.succeed(providers),
      streamChanges: Stream.empty,
    }),
  );

  const layerInstances = Layer.succeed(
    ProviderInstanceRegistry.ProviderInstanceRegistry,
    ProviderInstanceRegistry.ProviderInstanceRegistry.of({
      getInstance: (id) => {
        const provider = providers.find((candidate) => candidate.instanceId === id);
        if (provider === undefined) return Effect.undefined;
        const fake = {
          instanceId: provider.instanceId,
          driver: provider.driver,
          enabled: provider.enabled,
          consumeResetCredit:
            options.onConsumeInstanceCredit === undefined
              ? () => Effect.succeed("reset" as const)
              : (creditId?: string) =>
                  options.onConsumeInstanceCredit!(provider.instanceId, creditId),
        } as unknown as ProviderInstance;
        return Effect.succeed(fake);
      },
      listInstances: Effect.succeed([]),
      listUnavailable: Effect.succeed([]),
      streamChanges: Stream.empty,
      subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
    }),
  );

  const layerSources = Layer.succeed(
    UsageLimitSources.UsageLimitSources,
    UsageLimitSources.UsageLimitSources.of({
      current: Effect.succeed(sources),
      streamChanges: Stream.empty,
      refresh: Effect.sync(() => {
        options.onRefreshSources?.();
      }),
      consumeResetCredit: (input) =>
        options.onConsumeSourceCredit === undefined
          ? Effect.succeed({ outcome: "reset" as const })
          : options.onConsumeSourceCredit(input),
    }),
  );

  const seed = Layer.effectDiscard(
    Effect.gen(function* () {
      const projectStore = yield* ProjectStore.ProjectStoreV2;
      yield* projectStore.apply({
        sequence: 1,
        eventId: EventId.make("seed:project:fallback"),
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
          title: "Fallback Test",
          workspaceRoot: "/workspace/fallback",
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-10-18T00:00:00.000Z",
          updatedAt: "2026-10-18T00:00:00.000Z",
        },
      });
      const eventSink = yield* EventSink.EventSinkV2;
      const parentShell: OrchestrationV2ThreadShell = {
        ...liveThreadShell(parentThreadId, { activeRunId: parentRunId }),
        projectId,
        ...options.parentShell,
      };
      const baseEvents: Array<OrchestrationV2DomainEvent> = [
        threadCreatedEvent("seed:thread:parent", idleThreadProjection(parentShell).thread),
      ];
      if (parentShell.activeRunId !== null) {
        baseEvents.push(
          runEvent(
            "seed:run:parent",
            "run.created",
            makeRun(parentThreadId, parentShell.activeRunId, EPOCH, {
              providerInstanceId: codexId,
              modelSelection: { instanceId: codexId, model: "gpt-6.1-sol" },
              userMessageId: MessageId.make("msg:parent:1"),
              status: "running",
              startedAt: EPOCH,
            }),
          ),
        );
      }
      yield* eventSink.write({ events: [...baseEvents, ...(options.seedEvents ?? [])] });
    }),
  ).pipe(Layer.provideMerge(layerBase));

  const layerThreadsOverride =
    options.onDispatch === undefined
      ? Layer.empty
      : Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.map(ThreadManagement.ThreadManagementService, (real) =>
            ThreadManagement.ThreadManagementService.of({
              ...real,
              dispatch: (command) => options.onDispatch!(command, real.dispatch),
            }),
          ),
        ).pipe(Layer.provide(seed));

  const layerDeps = Layer.mergeAll(
    seed,
    layerSettingsOverride,
    layerThreadsOverride,
    layerProviders,
    layerInstances,
    layerSources,
  );

  return McpHttpServer.layerProviderFallbackToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(layerDeps),
  );
};

const callTool = (
  name: string,
  args: Record<string, unknown>,
  scope: McpInvocationContext.McpInvocationScope = threadScope(),
) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const raw = yield* server
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
      );
    return { isError: raw.isError === true, value: parseResult(raw) };
  });

const seedOwnedSubagentEvents = (options: {
  readonly origin?: "app_owned" | "provider_native";
  readonly remote?: boolean;
  readonly childRuntimeMode?: OrchestrationV2ThreadShell["runtimeMode"];
  readonly childInteractionMode?: OrchestrationV2ThreadShell["interactionMode"];
  readonly childArchived?: boolean;
  readonly childLinkOrigin?: OrchestrationV2ThreadShell["linkOrigin"];
  readonly runStatus: "interrupted" | "failed" | "completed" | "running";
  readonly usageLimitError?: boolean;
}): ReadonlyArray<OrchestrationV2DomainEvent> => {
  const childShell: OrchestrationV2ThreadShell = {
    ...liveThreadShell(childThreadId, {
      runtimeMode: options.childRuntimeMode ?? "full-access",
      interactionMode: options.childInteractionMode ?? "default",
      activeRunId: options.runStatus === "running" ? childRunId : null,
    }),
    projectId,
    createdBy: "agent",
    creationSource: options.origin === "provider_native" ? "provider" : "mcp",
    archivedAt: options.childArchived ? EPOCH : null,
    ...(options.childLinkOrigin === undefined ? {} : { linkOrigin: options.childLinkOrigin }),
    lineage: {
      rootThreadId: parentThreadId,
      parentThreadId,
      relationshipToParent: "subagent",
    },
  };
  const rootNodeId = NodeId.make("node:child-root");
  const events: Array<OrchestrationV2DomainEvent> = [
    {
      id: EventId.make("seed:subagent:parent"),
      type: "subagent.updated",
      threadId: parentThreadId,
      runId: parentRunId,
      occurredAt: EPOCH,
      payload: {
        id: childTaskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId: NodeId.make("node:parent-root"),
        origin: options.origin ?? "app_owned",
        createdBy: "agent",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: codexId,
        providerThreadId: null,
        childThreadId: options.remote ? null : childThreadId,
        nativeTaskRef: null,
        prompt: "Inspect tests",
        title: null,
        model: "gpt-6.1-sol",
        status: options.runStatus === "running" ? "running" : options.runStatus,
        result: null,
        startedAt: EPOCH,
        completedAt: options.runStatus === "running" ? null : EPOCH,
        updatedAt: EPOCH,
      },
    },
  ];
  if (options.remote) return events;
  events.push(
    threadCreatedEvent("seed:thread:child", idleThreadProjection(childShell).thread),
    runEvent(
      "seed:run:child",
      "run.created",
      makeRun(childThreadId, childRunId, EPOCH, {
        providerInstanceId: codexId,
        modelSelection: { instanceId: codexId, model: "gpt-6.1-sol" },
        userMessageId: MessageId.make("msg:child:1"),
        rootNodeId,
        status: options.runStatus,
        startedAt: EPOCH,
        completedAt: options.runStatus === "running" ? null : EPOCH,
        delegatedTaskId: childTaskId,
      }),
    ),
  );
  if (options.usageLimitError) {
    events.push({
      id: EventId.make("seed:error:child"),
      type: "turn-item.updated",
      threadId: childThreadId,
      runId: childRunId,
      occurredAt: EPOCH,
      payload: makeTurnItem(childThreadId, TurnItemId.make("item:child-error"), EPOCH, {
        runId: childRunId,
        nodeId: rootNodeId,
        ordinal: 1,
        status: "failed",
        type: "error",
        failure: {
          class: "usage_limit",
          message: "Rate limit reached",
          code: null,
          retryable: true,
          resetAt: "2026-10-18T05:00:00.000Z",
        },
      }),
    });
  }
  return events;
};

it.effect(
  "reads, updates global and per-device provider fallback policy, and clears device overrides",
  () =>
    Effect.gen(function* () {
      const initial = yield* callTool("t3_provider_fallback_read", { deviceId: "macbook-pro" });
      expect(initial.isError).toBe(false);
      expect(initial.value).toEqual({
        global: DEFAULT_PROVIDER_FALLBACK_POLICY,
        byDevice: {},
        deviceId: "macbook-pro",
        effective: DEFAULT_PROVIDER_FALLBACK_POLICY,
        inherited: true,
      });

      const updatedGlobal = yield* callTool("t3_provider_fallback_update", {
        enabled: true,
        order: [
          { instanceId: "codex", model: "gpt-6.1-sol", options: { reasoningEffort: "high" } },
          {
            instanceId: "claudeAgent",
            model: "claude-opus-5-5",
            options: [{ id: "effort", value: "medium" }],
          },
        ],
        switchBelowPercent: 10,
        minimumTargetPercent: 25,
        autoRedeem: true,
        includeMainThreads: true,
      });
      expect(updatedGlobal.isError).toBe(false);
      expect(updatedGlobal.value).toEqual({
        global: {
          enabled: true,
          order: [
            {
              instanceId: codexId,
              model: "gpt-6.1-sol",
              options: [{ id: "reasoningEffort", value: "high" }],
            },
            {
              instanceId: claudeId,
              model: "claude-opus-5-5",
              options: [{ id: "effort", value: "medium" }],
            },
          ],
          switchBelowPercent: 10,
          minimumTargetPercent: 25,
          autoRedeem: true,
          includeMainThreads: true,
        },
        byDevice: {},
      });

      const updatedDevice = yield* callTool("t3_provider_fallback_update", {
        deviceId: "macbook-pro",
        enabled: false,
        autoRedeem: false,
      });
      expect(updatedDevice.isError).toBe(false);
      expect(updatedDevice.value).toMatchObject({
        deviceId: "macbook-pro",
        inherited: false,
        effective: {
          enabled: false,
          autoRedeem: false,
          switchBelowPercent: 10,
          minimumTargetPercent: 25,
          includeMainThreads: true,
        },
      });

      const clearedDevice = yield* callTool("t3_provider_fallback_update", {
        deviceId: "macbook-pro",
        clear: true,
      });
      expect(clearedDevice.isError).toBe(false);
      expect(clearedDevice.value).toMatchObject({
        deviceId: "macbook-pro",
        inherited: true,
        byDevice: {},
        effective: { enabled: true, autoRedeem: true },
      });

      const saved = yield* (yield* Settings.ServerSettingsService).getSettings;
      expect(saved.providerFallback.enabled).toBe(true);
      expect(saved.providerFallbackByDevice).toEqual({});
    }).pipe(Effect.provide(makeHarness())),
);

it.effect(
  "rejects invalid fallback updates, unavailable providers/models, invalid options, and invalid clear combinations",
  () =>
    Effect.gen(function* () {
      expect((yield* callTool("t3_provider_fallback_update", {})).value).toMatchObject({
        code: "invalid_request",
      });
      expect((yield* callTool("t3_provider_fallback_update", { clear: true })).value).toMatchObject(
        {
          code: "invalid_request",
        },
      );
      expect(
        (yield* callTool("t3_provider_fallback_update", {
          deviceId: "macbook-pro",
          clear: true,
          enabled: false,
        })).value,
      ).toMatchObject({ code: "invalid_request" });
      expect(
        (yield* callTool("t3_provider_fallback_update", {
          order: [{ instanceId: "missing-provider", model: "x" }],
        })).value,
      ).toMatchObject({ code: "provider_unavailable" });
      expect(
        (yield* callTool("t3_provider_fallback_update", {
          order: [{ instanceId: "grok", model: "grok-4.7" }],
        })).value,
      ).toMatchObject({ code: "provider_unavailable" });
      expect(
        (yield* callTool("t3_provider_fallback_update", {
          order: [{ instanceId: "codex", model: "nonexistent-model" }],
        })).value,
      ).toMatchObject({ code: "model_unavailable" });
      expect(
        (yield* callTool("t3_provider_fallback_update", {
          order: [
            { instanceId: "codex", model: "gpt-6.1-sol", options: { reasoningEffort: "invalid" } },
          ],
        })).value,
      ).toMatchObject({ code: "invalid_request" });
    }).pipe(Effect.provide(makeHarness())),
);

it.effect(
  "enforces local full-access, linkOrigin, runtimeModeCeiling, and managed policy on policy writes and credit redemption",
  () => {
    let redeemed = 0;
    return Effect.gen(function* () {
      // Read-only client can read but cannot edit or redeem.
      expect(
        (yield* callTool("t3_provider_fallback_read", {}, clientScope("read-only"))).isError,
      ).toBe(false);
      expect(
        (yield* callTool("t3_provider_usage_limits", {}, clientScope("read-only"))).isError,
      ).toBe(false);

      const forbiddenScopes: ReadonlyArray<McpInvocationContext.McpInvocationScope> = [
        clientScope("read-only"),
        clientScope("auto"),
        clientScope("full-access", { linked: true }),
        clientScope("full-access", { environmentId: otherEnvironmentId }),
        threadScope({ runtimeModeCeiling: "auto" }),
        threadScope({ environmentId: otherEnvironmentId }),
      ];

      for (const scope of forbiddenScopes) {
        expect(
          (yield* callTool("t3_provider_fallback_update", { enabled: true }, scope)).value,
        ).toMatchObject({
          code: "capability_denied",
        });
        expect(
          (yield* callTool(
            "t3_provider_reset_credit_redeem",
            { instanceId: "claudeAgent", creditId: "grant-5h-1" },
            scope,
          )).value,
        ).toMatchObject({ code: "capability_denied" });
      }

      // Local full-access outside client is permitted.
      expect(
        (yield* callTool(
          "t3_provider_fallback_update",
          { enabled: true },
          clientScope("full-access"),
        )).isError,
      ).toBe(false);
      expect(
        (yield* callTool(
          "t3_provider_reset_credit_redeem",
          { instanceId: "claudeAgent", creditId: "grant-5h-1" },
          clientScope("full-access"),
        )).value,
      ).toEqual({
        outcome: "reset",
        creditId: "grant-5h-1",
        instanceId: claudeId,
      });
      expect(redeemed).toBe(1);
    }).pipe(
      Effect.provide(
        makeHarness({
          onConsumeInstanceCredit: () =>
            Effect.sync(() => {
              redeemed += 1;
              return "reset" as const;
            }),
        }),
      ),
    );
  },
);

it.effect(
  "blocks writes from non-full-access threads, linked-origin threads, and managed locks",
  () =>
    Effect.gen(function* () {
      const update = yield* callTool("t3_provider_fallback_update", { enabled: true });
      expect(update.value).toMatchObject({ code: "capability_denied" });
      const redeem = yield* callTool("t3_provider_reset_credit_redeem", {
        instanceId: "claudeAgent",
        creditId: "grant-5h-1",
      });
      expect(redeem.value).toMatchObject({ code: "capability_denied" });
    }).pipe(
      Effect.provide(
        makeHarness({
          parentShell: {
            linkOrigin: { sessionId: "peer-1", label: "Peer", access: "full-access" },
          },
        }),
      ),
    ),
);

it.effect(
  "exposes sanitized usage limits without private auth metadata and redeems only explicitly offered credits",
  () => {
    let providerRefreshes = 0;
    let sourceRefreshes = 0;
    const redeemedInstances: Array<string> = [];
    const redeemedSources: Array<string> = [];

    return Effect.gen(function* () {
      const limits = yield* callTool("t3_provider_usage_limits", {});
      expect(limits.isError).toBe(false);
      expect(providerRefreshes).toBe(0);
      expect(sourceRefreshes).toBe(0);

      const serialized = JSON.stringify(limits.value);
      for (const secret of [
        "secret-codex@example.com",
        "secret-claude@example.com",
        "private-hub-user@example.com",
        "prof-secret-123",
        "ws-secret-456",
        "hub-ws-secret-999",
        "fp-secret-codex-token-hash",
        "fp-secret-claude-token-hash",
        "fp-secret-hub-hash",
        "internal-hub.local",
      ]) {
        expect(serialized).not.toContain(secret);
      }

      expect(limits.value).toMatchObject({
        providers: [
          {
            instanceId: codexId,
            windows: [{ id: "primary", usedPercent: 85, remainingPercent: 15 }],
          },
          {
            instanceId: claudeId,
            windows: [{ id: "five_hour", usedPercent: 100, remainingPercent: 0 }],
            resetCredits: {
              availableCount: 2,
              credits: [
                { creditId: "grant-5h-1", label: "5-hour reset", availableCount: 1 },
                { creditId: "grant-weekly-1", label: "Weekly reset", availableCount: 1 },
              ],
            },
          },
        ],
        sources: [
          {
            sourceId,
            kind: "cliproxy",
            accounts: [
              {
                accountId: "acct-1",
                windows: [{ id: "primary", usedPercent: 92, remainingPercent: 8 }],
                resetCredits: {
                  availableCount: 1,
                  credits: [{ creditId: "hub-credit-42", availableCount: 1 }],
                },
              },
            ],
          },
        ],
      });

      // Explicit refresh probes providers and sources.
      expect(
        (yield* callTool("t3_provider_usage_limits", { instanceId: "claudeAgent", refresh: true }))
          .isError,
      ).toBe(false);
      expect(providerRefreshes).toBe(1);
      expect(sourceRefreshes).toBe(1);

      // Unknown instance fails instead of guessing.
      expect(
        (yield* callTool("t3_provider_usage_limits", { instanceId: "missing" })).value,
      ).toMatchObject({
        code: "provider_unavailable",
      });

      // Unoffered / guessed credit IDs are refused without calling redemption.
      expect(
        (yield* callTool("t3_provider_reset_credit_redeem", {
          instanceId: "claudeAgent",
          creditId: "guessed-credit-id",
        })).value,
      ).toMatchObject({ code: "invalid_request" });
      expect(
        (yield* callTool("t3_provider_reset_credit_redeem", {
          instanceId: "codex",
          creditId: "any-credit",
        })).value,
      ).toMatchObject({ code: "invalid_request" });
      expect(
        (yield* callTool("t3_provider_reset_credit_redeem", {
          sourceId: "hub-1",
          accountId: "acct-1",
          creditId: "wrong-hub-credit",
        })).value,
      ).toMatchObject({ code: "invalid_request" });
      expect(redeemedInstances).toEqual([]);
      expect(redeemedSources).toEqual([]);

      // Explicit offered credits succeed.
      expect(
        (yield* callTool("t3_provider_reset_credit_redeem", {
          instanceId: "claudeAgent",
          creditId: "grant-weekly-1",
        })).value,
      ).toEqual({
        outcome: "reset",
        creditId: "grant-weekly-1",
        instanceId: claudeId,
      });
      expect(
        (yield* callTool("t3_provider_reset_credit_redeem", {
          sourceId: "hub-1",
          accountId: "acct-1",
          creditId: "hub-credit-42",
        })).value,
      ).toEqual({
        outcome: "reset",
        creditId: "hub-credit-42",
        sourceId,
        accountId: "acct-1",
      });
      expect(redeemedInstances).toEqual(["claudeAgent:grant-weekly-1"]);
      expect(redeemedSources).toEqual(["hub-1:acct-1:hub-credit-42"]);
    }).pipe(
      Effect.provide(
        makeHarness({
          onRefreshProviders: () => {
            providerRefreshes += 1;
          },
          onRefreshSources: () => {
            sourceRefreshes += 1;
          },
          onConsumeInstanceCredit: (id, creditId) =>
            Effect.sync(() => {
              redeemedInstances.push(`${id}:${creditId ?? ""}`);
              return "reset" as const;
            }),
          onConsumeSourceCredit: (input) =>
            Effect.sync(() => {
              redeemedSources.push(`${input.sourceId}:${input.accountId}:${input.creditId}`);
              return { outcome: "reset" as const };
            }),
        }),
      ),
    );
  },
);

it.effect(
  "resumes an owned usage-limited T3 subagent via message.dispatch with manualContinuationOfRunId and useProviderFallback",
  () => {
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const nextRunId = RunId.make("run:fallback-child-2");

    return Effect.gen(function* () {
      const result = yield* callTool("task_resume_fallback", {
        taskId: childTaskId,
        clientRequestId: "resume-key-1",
      });
      expect(result.isError).toBe(false);
      expect(result.value).toMatchObject({
        taskId: childTaskId,
        childThreadId,
        continuedRunId: childRunId,
        runId: nextRunId,
        providerInstanceId: claudeId,
        model: "claude-opus-5-5",
        status: "starting",
      });
      expect(dispatched).toHaveLength(1);
      const command = dispatched[0];
      expect(command).toMatchObject({
        type: "message.dispatch",
        threadId: childThreadId,
        text: "",
        attachments: [],
        manualContinuationOfRunId: childRunId,
        useProviderFallback: true,
        dispatchMode: { type: "start_immediately" },
        senderThreadId: parentThreadId,
        createdBy: "agent",
        creationSource: "mcp",
      });
      expect("freshContext" in (command as object)).toBe(false);
    }).pipe(
      Effect.provide(
        makeHarness({
          seedEvents: seedOwnedSubagentEvents({
            runStatus: "failed",
            usageLimitError: true,
          }),
          onDispatch: (command) => {
            dispatched.push(command);
            if (command.type !== "message.dispatch") {
              return Effect.die(`unexpected command: ${command.type}`);
            }
            const created = makeRun(childThreadId, nextRunId, EPOCH, {
              ordinal: 2,
              providerInstanceId: claudeId,
              modelSelection: { instanceId: claudeId, model: "claude-opus-5-5" },
              userMessageId: command.messageId,
              status: "starting",
              manualContinuationOfRunId: command.manualContinuationOfRunId,
              delegatedTaskId: childTaskId,
            });
            return Effect.succeed({
              sequence: 10,
              storedEvents: [
                {
                  sequence: 10,
                  commandId: command.commandId,
                  event: runEvent("dispatched:run:2", "run.created", created),
                },
              ],
            });
          },
        }),
      ),
    );
  },
);

it.effect(
  "resumes an owned interrupted T3 subagent by child threadId and supports idempotent retry",
  () => {
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const nextRunId = RunId.make("run:fallback-child-2");

    return Effect.gen(function* () {
      const first = yield* callTool("task_resume_fallback", {
        threadId: childThreadId,
        clientRequestId: "retry-key-1",
      });
      expect(first.isError).toBe(false);
      expect(first.value).toMatchObject({
        taskId: childTaskId,
        childThreadId,
        continuedRunId: childRunId,
        runId: nextRunId,
      });

      // Persist the created run into the projection so the retry hits the idempotent replay branch.
      const sink = yield* EventSink.EventSinkV2;
      const cmd = dispatched[0];
      if (cmd?.type === "message.dispatch") {
        yield* sink.write({
          events: [
            runEvent(
              "seed:replayed:run",
              "run.created",
              makeRun(childThreadId, nextRunId, EPOCH, {
                ordinal: 2,
                providerInstanceId: claudeId,
                modelSelection: { instanceId: claudeId, model: "claude-opus-5-5" },
                userMessageId: cmd.messageId,
                status: "running",
                manualContinuationOfRunId: childRunId,
                delegatedTaskId: childTaskId,
              }),
            ),
          ],
        });
      }

      const replay = yield* callTool("task_resume_fallback", {
        threadId: childThreadId,
        clientRequestId: "retry-key-1",
      });
      expect(replay.isError).toBe(false);
      expect(replay.value).toMatchObject({
        taskId: childTaskId,
        childThreadId,
        continuedRunId: childRunId,
        runId: nextRunId,
        status: "running",
      });
      expect(dispatched).toHaveLength(1);
    }).pipe(
      Effect.provide(
        makeHarness({
          seedEvents: seedOwnedSubagentEvents({ runStatus: "interrupted" }),
          onDispatch: (command) => {
            dispatched.push(command);
            if (command.type !== "message.dispatch") {
              return Effect.die(`unexpected command: ${command.type}`);
            }
            const created = makeRun(childThreadId, nextRunId, EPOCH, {
              ordinal: 2,
              providerInstanceId: claudeId,
              modelSelection: { instanceId: claudeId, model: "claude-opus-5-5" },
              userMessageId: command.messageId,
              status: "starting",
              manualContinuationOfRunId: command.manualContinuationOfRunId,
              delegatedTaskId: childTaskId,
            });
            return Effect.succeed({
              sequence: 11,
              storedEvents: [
                {
                  sequence: 11,
                  commandId: command.commandId,
                  event: runEvent("dispatched:run:2", "run.created", created),
                },
              ],
            });
          },
        }),
      ),
    );
  },
);

it.effect(
  "refuses task_resume_fallback for outside clients, native subagents, completed tasks, remote tasks, and mode escalations",
  () =>
    Effect.gen(function* () {
      // Outside client cannot see or call task_resume_fallback via McpServer.
      const outsideExit = yield* Effect.exit(
        callTool("task_resume_fallback", { taskId: childTaskId }, clientScope("full-access")),
      );
      expect(Exit.isFailure(outsideExit)).toBe(true);

      // Completed subagent is refused.
      expect(
        (yield* callTool("task_resume_fallback", { taskId: childTaskId })).value,
      ).toMatchObject({
        code: "thread_not_sendable",
      });

      // Unowned thread is refused.
      expect(
        (yield* callTool("task_resume_fallback", { threadId: parentThreadId })).value,
      ).toMatchObject({
        code: "capability_denied",
      });
    }).pipe(
      Effect.provide(
        makeHarness({
          seedEvents: seedOwnedSubagentEvents({ runStatus: "completed" }),
        }),
      ),
    ),
);

it.effect(
  "refuses task_resume_fallback when child exceeds caller runtimeMode or belongs to a provider-native or remote task",
  () =>
    Effect.gen(function* () {
      const escalated = yield* callTool("task_resume_fallback", { taskId: childTaskId });
      expect(escalated.value).toMatchObject({ code: "runtime_mode_escalation_denied" });
    }).pipe(
      Effect.provide(
        makeHarness({
          parentShell: { runtimeMode: "auto" },
          seedEvents: seedOwnedSubagentEvents({
            runStatus: "interrupted",
            childRuntimeMode: "full-access",
          }),
        }),
      ),
    ),
);

it.effect("refuses task_resume_fallback for provider-native subagents and remote tasks", () =>
  Effect.gen(function* () {
    expect((yield* callTool("task_resume_fallback", { taskId: childTaskId })).value).toMatchObject({
      code: "thread_not_sendable",
    });
  }).pipe(
    Effect.provide(
      makeHarness({
        seedEvents: seedOwnedSubagentEvents({
          origin: "provider_native",
          runStatus: "interrupted",
        }),
      }),
    ),
  ),
);

it.effect("refuses task_resume_fallback for remote tasks on linked environments", () =>
  Effect.gen(function* () {
    expect((yield* callTool("task_resume_fallback", { taskId: childTaskId })).value).toMatchObject({
      code: "capability_denied",
    });
  }).pipe(
    Effect.provide(
      makeHarness({
        seedEvents: seedOwnedSubagentEvents({
          remote: true,
          runStatus: "interrupted",
        }),
      }),
    ),
  ),
);

it.effect(
  "refuses task_resume_fallback when fenced caller linkOrigin does not match child linkOrigin",
  () =>
    Effect.gen(function* () {
      expect(
        (yield* callTool("task_resume_fallback", { taskId: childTaskId })).value,
      ).toMatchObject({
        code: "capability_denied",
      });
    }).pipe(
      Effect.provide(
        makeHarness({
          parentShell: {
            runtimeMode: "auto",
            linkOrigin: { sessionId: "link-a", label: "Machine A", access: "auto" },
          },
          seedEvents: seedOwnedSubagentEvents({
            runStatus: "interrupted",
            childRuntimeMode: "auto",
            childLinkOrigin: { sessionId: "link-b", label: "Machine B", access: "auto" },
          }),
        }),
      ),
    ),
);

it.effect("refuses fallback update when managedPolicy locks providerFallback", () =>
  Effect.gen(function* () {
    const result = yield* callTool("t3_provider_fallback_update", { enabled: true });
    expect(result.value).toMatchObject({ code: "capability_denied" });
  }).pipe(
    Effect.provide(
      makeHarness({
        managedPolicy: {
          organization: "Acme Corp",
          lockedSettings: ["providerFallback"],
        },
      }),
    ),
  ),
);
