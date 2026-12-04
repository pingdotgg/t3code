import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import {
  AuthSessionId,
  CHAT_THREAD_TAG,
  CommandId,
  EnvironmentId,
  EventId,
  isSilentTriggerMessageId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  SILENT_TRIGGER_MESSAGE_ID_PREFIX,
  silentTriggerMessageId,
  ThreadId,
  TurnItemId,
  withMessageSenderNote,
  type OrchestrationV2Command,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import { vi } from "vite-plus/test";

import * as CheckpointStore from "../../checkpointing/CheckpointStore.ts";
import { threadCommand } from "../../cli/thread.ts";
import * as ServerConfig from "../../config.ts";
import * as McpBridge from "../../mcp/AcpMcpStdioBridge.ts";
import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import * as McpSessionRegistryTestkit from "../../mcp/McpSessionRegistry.testkit.ts";
import * as OrchestratorMcpService from "../../mcp/OrchestratorMcpService.ts";
import { CodexProviderCapabilitiesV2 } from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderTurnStartServiceTestkit from "../../orchestration-v2/ProviderTurnStartService.testkit.ts";
import * as RuntimeLayer from "../../orchestration-v2/runtimeLayer.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as RemoteDelegation from "../../peer/RemoteDelegation.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../../project/ProjectEnrichmentService.ts";
import * as WorktreeSetupTracker from "../../project/WorktreeSetupTracker.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ModelManifest from "../../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../../serverRuntimeState.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as SourceControlProviderRegistry from "../../sourceControl/SourceControlProviderRegistry.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../../workspace/WorkspacePaths.ts";
import {
  filterChatThreadProjection,
  isChatVisibleDomainEvent,
  isChatVisibleMessage,
  isChatVisibleTurnItem,
} from "../chatMode/ChatFilter.ts";
import * as ChatFind from "../chatMode/ChatFind.ts";
import * as ChatGuestShare from "../chatMode/ChatGuestShare.ts";
import {
  idleOnlyDispatchRefusal,
  resolveThreadSendDispatchOptions,
  shouldSkipIdleOnlyWorktreeRestore,
  validateThreadSendOptions,
} from "./threadSend.ts";
import { threadSendDeliveryText, threadSendForkArgs } from "./threadSendCli.ts";

vi.mock("../../auth/EnvironmentAuth.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../auth/EnvironmentAuth.ts")>();
  return {
    ...actual,
    layerRuntime: Layer.mock(actual.EnvironmentAuth)({
      issueMcpClientSession: () =>
        Effect.map(DateTime.now, (expiresAt) => ({
          sessionId: AuthSessionId.make("test-session"),
          token: "synthetic-token",
          expiresAt,
        })),
      revokeSession: () => Effect.succeed(true),
    }),
  };
});

const codex = ProviderInstanceId.make("codex");
const baseNowIso = "2026-12-04T12:00:00.000Z";
const baseNow = DateTime.makeUnsafe(baseNowIso);
const baseNowMs = DateTime.toEpochMillis(baseNow);

const externalScope: McpInvocationScope = {
  environmentId: EnvironmentId.make("env-thread-send-test"),
  capabilities: new Set(["orchestration"]),
  issuedAt: baseNowMs,
  requestNamespace: "client:thread-send-test",
  thread: undefined,
  client: {
    sessionId: AuthSessionId.make("session-thread-send-test"),
    label: "t3 thread cli",
    access: "full-access",
  },
};

const baseDispatchCommand = (
  overrides: Partial<Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>> = {},
): Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }> => ({
  type: "message.dispatch",
  commandId: CommandId.make("cmd:idle-only"),
  threadId: ThreadId.make("thread:idle-only"),
  messageId: MessageId.make("msg:idle-only"),
  text: "Check status.",
  attachments: [],
  dispatchMode: { type: "start_immediately" },
  createdBy: "agent",
  creationSource: "mcp",
  idleOnly: true,
  ...overrides,
});

const baseProjection = (
  overrides: {
    readonly thread?: Partial<OrchestrationV2ThreadProjection["thread"]>;
    readonly runs?: ReadonlyArray<OrchestrationV2Run>;
    readonly turnItems?: OrchestrationV2ThreadProjection["turnItems"];
    readonly runtimeRequests?: OrchestrationV2ThreadProjection["runtimeRequests"];
  } = {},
): Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "turnItems" | "runtimeRequests"> => ({
  thread: {
    id: ThreadId.make("thread:idle-only"),
    projectId: ProjectId.make("project:idle-only"),
    title: "Idle test",
    createdBy: "user",
    creationSource: "web",
    providerInstanceId: codex,
    modelSelection: { instanceId: codex, model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    lineage: { parentThreadId: null, relationshipToParent: null, sideChat: false },
    forkedFrom: null,
    activeProviderThreadId: null,
    settledOverride: null,
    settledAt: null,
    unsettledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    lastSnoozeWakeAt: null,
    archivedAt: null,
    deletedAt: null,
    lastVisitedAt: baseNow,
    createdAt: baseNow,
    updatedAt: baseNow,
    ...overrides.thread,
  } as OrchestrationV2ThreadProjection["thread"],
  runs: overrides.runs ?? [],
  turnItems: overrides.turnItems ?? [],
  runtimeRequests: overrides.runtimeRequests ?? [],
});

const makeRun = (
  id: string,
  status: OrchestrationV2Run["status"],
  overrides: Partial<OrchestrationV2Run> = {},
): OrchestrationV2Run => ({
  id: RunId.make(id),
  threadId: ThreadId.make("thread:idle-only"),
  ordinal: 1,
  providerInstanceId: codex,
  modelSelection: { instanceId: codex, model: "gpt-5.4" },
  providerThreadId: null as never,
  userMessageId: MessageId.make(`msg:${id}`),
  rootNodeId: NodeId.make(`node:${id}`),
  activeAttemptId: null,
  status,
  requestedAt: baseNow,
  startedAt: status === "queued" ? null : baseNow,
  completedAt:
    status === "completed" || status === "failed" || status === "interrupted" ? baseNow : null,
  checkpointId: null,
  contextHandoffId: null,
  ...overrides,
});

describe("threadSend options & pure helpers", () => {
  it("validates idleOnly mode combinations and resolves silent trigger options", () => {
    expect(validateThreadSendOptions({ idleOnly: true })).toBeUndefined();
    expect(validateThreadSendOptions({ idleOnly: true, mode: "auto" })).toBeUndefined();
    expect(validateThreadSendOptions({ idleOnly: true, mode: "queue" })).toBeUndefined();
    expect(validateThreadSendOptions({ idleOnly: true, mode: "steer" })).toContain("steer");
    expect(validateThreadSendOptions({ idleOnly: true, mode: "restart" })).toContain("restart");
    expect(validateThreadSendOptions({ idleOnly: true, mode: "fyi" })).toContain("fyi");
    expect(validateThreadSendOptions({ mode: "fyi", freshContext: true })).toContain("fyi");
    expect(validateThreadSendOptions({ mode: "fyi", outputSchema: { type: "object" } })).toContain(
      "fyi",
    );
    expect(validateThreadSendOptions({ mode: "fyi" })).toBeUndefined();
    expect(validateThreadSendOptions({ mode: "steer" })).toBeUndefined();

    const baseId = MessageId.make("message:mcp:test:1");
    const normal = resolveThreadSendDispatchOptions({}, baseId);
    expect(normal).toEqual({ messageId: baseId, createdBy: "agent" });
    expect(isSilentTriggerMessageId(normal.messageId)).toBe(false);

    const silent = resolveThreadSendDispatchOptions({ silent: true, idleOnly: true }, baseId);
    expect(silent.createdBy).toBe("agent");
    expect(silent.idleOnly).toBe(true);
    expect(silent.messageId.startsWith(SILENT_TRIGGER_MESSAGE_ID_PREFIX)).toBe(true);
    expect(isSilentTriggerMessageId(silent.messageId)).toBe(true);
    expect(silentTriggerMessageId(silent.messageId)).toBe(silent.messageId);

    // Silent triggers preserve target-agent provenance notes (including linkedSender).
    expect(
      withMessageSenderNote(
        {
          createdBy: silent.createdBy,
          creationSource: "mcp",
          senderThreadId: ThreadId.make("thread:caller"),
        },
        "Run periodic check.",
      ),
    ).toContain("sent this message, not the user.");
    expect(
      withMessageSenderNote(
        {
          createdBy: silent.createdBy,
          creationSource: "mcp",
          linkedSender: {
            environmentId: EnvironmentId.make("env-remote"),
            threadId: ThreadId.make("thread:remote"),
            title: "Remote",
          },
        },
        "Run periodic check.",
      ),
    ).toContain("on linked environment");

    expect(threadSendForkArgs({ idleOnly: false, silent: false })).toEqual({});
    expect(threadSendForkArgs({ idleOnly: true, silent: true })).toEqual({
      idleOnly: true,
      silent: true,
    });
    expect(threadSendDeliveryText("skipped")).toBe("Skipped.");
    expect(threadSendDeliveryText("queued")).toBe("Queued.");
    expect(threadSendDeliveryText("started")).toBe("Sent.");
  });

  it("refuses idleOnly dispatches on every busy or ineligible state and allows eligible states", () => {
    const okCtx = { nowMs: baseNowMs, providerEnabled: true, worktreePreparing: false };
    const cmd = baseDispatchCommand();

    expect(
      idleOnlyDispatchRefusal(
        baseDispatchCommand({ idleOnly: undefined }),
        baseProjection({ thread: { archivedAt: baseNow } }),
        okCtx,
      ),
    ).toBeUndefined();
    expect(idleOnlyDispatchRefusal(cmd, baseProjection(), okCtx)).toBeUndefined();
    expect(
      idleOnlyDispatchRefusal(
        cmd,
        baseProjection({
          thread: {
            settledOverride: "active",
            snoozedUntil: DateTime.makeUnsafe("2026-12-04T11:59:59.000Z"),
          },
          runs: [makeRun("r-done", "completed")],
        }),
        okCtx,
      ),
    ).toBeUndefined();

    expect(
      idleOnlyDispatchRefusal(cmd, baseProjection({ thread: { deletedAt: baseNow } }), okCtx),
    ).toBe("deleted");
    expect(
      idleOnlyDispatchRefusal(cmd, baseProjection({ thread: { archivedAt: baseNow } }), okCtx),
    ).toBe("archived");
    expect(
      idleOnlyDispatchRefusal(
        cmd,
        baseProjection({ thread: { settledOverride: "settled" } }),
        okCtx,
      ),
    ).toBe("settled");
    expect(
      idleOnlyDispatchRefusal(
        cmd,
        baseProjection({
          thread: { snoozedUntil: DateTime.makeUnsafe("2026-12-04T12:05:00.000Z") },
        }),
        okCtx,
      ),
    ).toBe("snoozed");
    expect(
      idleOnlyDispatchRefusal(cmd, baseProjection({ runs: [makeRun("r-q", "queued")] }), okCtx),
    ).toBe("queued_run");
    expect(
      idleOnlyDispatchRefusal(cmd, baseProjection({ runs: [makeRun("r-live", "running")] }), okCtx),
    ).toBe("live_run");
    expect(
      idleOnlyDispatchRefusal(cmd, baseProjection({ runs: [makeRun("r-wait", "waiting")] }), okCtx),
    ).toBe("live_run");
    expect(
      idleOnlyDispatchRefusal(
        cmd,
        baseProjection({
          turnItems: [
            {
              id: TurnItemId.make("item-runless-pending"),
              runId: null,
              type: "user_message",
              status: "pending",
              inputIntent: "steer",
            } as never,
          ],
        }),
        okCtx,
      ),
    ).toBeUndefined();
    expect(
      idleOnlyDispatchRefusal(
        cmd,
        baseProjection({
          turnItems: [
            {
              id: TurnItemId.make("item-bound-pending"),
              runId: RunId.make("run-1"),
              type: "user_message",
              status: "pending",
              inputIntent: "steer",
            } as never,
          ],
        }),
        okCtx,
      ),
    ).toBe("queued_run");
    expect(
      idleOnlyDispatchRefusal(
        cmd,
        baseProjection({
          runtimeRequests: [
            {
              id: RuntimeRequestId.make("req-1"),
              status: "pending",
            } as never,
          ],
        }),
        okCtx,
      ),
    ).toBe("pending_request");
    expect(
      idleOnlyDispatchRefusal(
        cmd,
        baseProjection({
          runs: [
            makeRun("r-wt", "failed", {
              startedAt: null,
              workspacePreparation: { type: "worktree", baseRef: "origin/main" } as never,
            }),
          ],
        }),
        okCtx,
      ),
    ).toBe("worktree_missing");
    expect(
      idleOnlyDispatchRefusal(cmd, baseProjection(), { ...okCtx, worktreePreparing: true }),
    ).toBe("worktree_preparing");
    expect(
      idleOnlyDispatchRefusal(cmd, baseProjection(), { ...okCtx, providerEnabled: false }),
    ).toBe("provider_disabled");
    expect(
      idleOnlyDispatchRefusal(
        cmd,
        baseProjection({
          runs: [makeRun("r-limit", "failed")],
          turnItems: [
            {
              id: TurnItemId.make("err-1"),
              threadId: ThreadId.make("thread:idle-only"),
              runId: RunId.make("r-limit"),
              nodeId: NodeId.make("node:r-limit"),
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              type: "error",
              status: "failed",
              title: "Rate limit",
              startedAt: baseNow,
              completedAt: baseNow,
              updatedAt: baseNow,
              message: "Rate limited",
              failure: {
                class: "usage_limit",
                retryable: true,
                resetAt: "2026-12-04T13:00:00.000Z",
              },
            } as never,
          ],
        }),
        okCtx,
      ),
    ).toBe("usage_limit");
    // Expired usage limit no longer blocks.
    expect(
      idleOnlyDispatchRefusal(
        cmd,
        baseProjection({
          runs: [makeRun("r-limit-old", "failed")],
          turnItems: [
            {
              id: TurnItemId.make("err-old"),
              threadId: ThreadId.make("thread:idle-only"),
              runId: RunId.make("r-limit-old"),
              nodeId: NodeId.make("node:r-limit-old"),
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              type: "error",
              status: "failed",
              title: "Rate limit",
              startedAt: baseNow,
              completedAt: baseNow,
              updatedAt: baseNow,
              message: "Rate limited",
              failure: {
                class: "usage_limit",
                retryable: true,
                resetAt: "2026-12-04T11:00:00.000Z",
              },
            } as never,
          ],
        }),
        okCtx,
      ),
    ).toBeUndefined();
  });

  it("hides silent triggers in ChatFilter for messages, turn items, events, and projections", () => {
    const silentId = silentTriggerMessageId(MessageId.make("mcp:chat-silent"));
    const message = {
      id: silentId,
      threadId: ThreadId.make("thread:chat"),
      runId: RunId.make("run:1"),
      nodeId: NodeId.make("node:1"),
      role: "user" as const,
      text: "Silent trigger",
      attachments: [],
      streaming: false,
      createdBy: "system" as const,
      creationSource: "mcp" as const,
      createdAt: baseNow,
      updatedAt: baseNow,
    };
    const item = {
      id: TurnItemId.make("item:silent"),
      threadId: ThreadId.make("thread:chat"),
      runId: RunId.make("run:1"),
      nodeId: NodeId.make("node:1"),
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      type: "user_message" as const,
      status: "completed" as const,
      title: null,
      startedAt: baseNow,
      completedAt: baseNow,
      updatedAt: baseNow,
      messageId: silentId,
      text: "Silent trigger",
      attachments: [],
      createdBy: "system" as const,
      creationSource: "mcp" as const,
      inputIntent: "turn_start" as const,
    };

    expect(isChatVisibleMessage(message)).toBe(false);
    expect(isChatVisibleMessage({ ...message, createdBy: "user" })).toBe(false);
    expect(isChatVisibleTurnItem(item)).toBe(false);
    expect(isChatVisibleTurnItem({ ...item, createdBy: "user" })).toBe(false);
    expect(
      isChatVisibleDomainEvent({
        id: EventId.make("ev-1"),
        type: "message.updated",
        threadId: message.threadId,
        occurredAt: baseNow,
        payload: message,
      }),
    ).toBe(false);
    expect(
      isChatVisibleDomainEvent({
        id: EventId.make("ev-2"),
        type: "turn-item.updated",
        threadId: item.threadId,
        occurredAt: baseNow,
        payload: item,
      }),
    ).toBe(false);

    const filtered = filterChatThreadProjection({
      thread: { id: message.threadId, tags: [CHAT_THREAD_TAG] } as never,
      messages: [message],
      turnItems: [item],
      visibleTurnItems: [
        {
          position: 0,
          visibility: "local",
          sourceThreadId: message.threadId,
          sourceItemId: item.id,
          item,
        },
      ],
    } as unknown as OrchestrationV2ThreadProjection);
    expect(filtered.messages).toHaveLength(0);
    expect(filtered.turnItems).toHaveLength(0);
    expect(filtered.visibleTurnItems).toHaveLength(0);

    // Classic and Chat in-thread Find and Guest Share hide silent triggers.
    expect(ChatFind.shouldEmitSegments(item, false)).toBe(false);
    expect(ChatFind.shouldEmitSegments(item, true)).toBe(false);
    const identityHelpers = {
      withoutFileText: <T>(x: T) => x,
      projectTurnItemForDetail: <T>(x: T) => x,
    };
    expect(ChatGuestShare.projectItem({ tags: [] }, item, identityHelpers)).toBeNull();
    expect(
      ChatGuestShare.projectItem({ tags: [CHAT_THREAD_TAG] }, item, identityHelpers),
    ).toBeNull();
    expect(ChatGuestShare.visibleMessages({ tags: [] }, [message])).toHaveLength(0);
    expect(ChatGuestShare.visibleMessages({ tags: [CHAT_THREAD_TAG] }, [message])).toHaveLength(0);
    const silentItemWithAttachment = {
      ...item,
      attachments: [
        {
          id: "att-secret" as never,
          type: "file" as const,
          name: "secret.txt",
          mimeType: "text/plain",
          sizeBytes: 12,
        },
      ],
    };
    expect(
      ChatGuestShare.attachmentsFromTimelineItem({ tags: [] }, silentItemWithAttachment),
    ).toEqual([]);
    expect(
      ChatGuestShare.attachmentsFromTimelineItem(
        { tags: [CHAT_THREAD_TAG] },
        silentItemWithAttachment,
      ),
    ).toEqual([]);

    // Worktree restore is skipped on every ineligible idleOnly target.
    const okRestoreCtx = { nowMs: baseNowMs, providerEnabled: true };
    expect(shouldSkipIdleOnlyWorktreeRestore({}, baseProjection(), okRestoreCtx)).toBe(false);
    expect(
      shouldSkipIdleOnlyWorktreeRestore({ idleOnly: true }, baseProjection(), okRestoreCtx),
    ).toBe(false);
    expect(
      shouldSkipIdleOnlyWorktreeRestore(
        { idleOnly: true },
        baseProjection({
          thread: { snoozedUntil: DateTime.makeUnsafe("2026-12-04T12:05:00.000Z") },
        }),
        okRestoreCtx,
      ),
    ).toBe(true);
    expect(
      shouldSkipIdleOnlyWorktreeRestore(
        { idleOnly: true },
        baseProjection({
          thread: { snoozedUntil: DateTime.makeUnsafe("2026-12-04T11:55:00.000Z") },
        }),
        okRestoreCtx,
      ),
    ).toBe(false);
    expect(
      shouldSkipIdleOnlyWorktreeRestore({ idleOnly: true }, baseProjection(), {
        nowMs: baseNowMs,
        providerEnabled: false,
      }),
    ).toBe(true);
    expect(
      shouldSkipIdleOnlyWorktreeRestore(
        { idleOnly: true },
        baseProjection({
          runtimeRequests: [{ id: RuntimeRequestId.make("req-wt"), status: "pending" } as never],
        }),
        okRestoreCtx,
      ),
    ).toBe(true);
    expect(
      shouldSkipIdleOnlyWorktreeRestore(
        { idleOnly: true },
        baseProjection({
          runs: [makeRun("r-wt-ul", "failed")],
          turnItems: [
            {
              id: TurnItemId.make("err-wt-ul"),
              threadId: ThreadId.make("thread:idle-only"),
              runId: RunId.make("r-wt-ul"),
              nodeId: NodeId.make("node:r-wt-ul"),
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              type: "error",
              status: "failed",
              title: "Usage limit",
              startedAt: baseNow,
              completedAt: baseNow,
              updatedAt: baseNow,
              failure: {
                class: "usage_limit",
                retryable: true,
                resetAt: "2026-12-04T13:00:00.000Z",
              },
            } as never,
          ],
        }),
        okRestoreCtx,
      ),
    ).toBe(true);
  });
});

const layerPlatformTest = Layer.merge(
  Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
  Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
    resolveLink: () => Effect.die("unused title link"),
  }),
);
const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-fork-thread-send-",
});
const providerInstance: ProviderInstance = {
  instanceId: codex,
  driverKind: ProviderDriverKind.make("codex"),
  continuationIdentity: {
    driverKind: ProviderDriverKind.make("codex"),
    continuationKey: "codex:thread-send-test",
  },
  displayName: "codex",
  enabled: true,
  snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
  orchestrationAdapter: {
    instanceId: codex,
    driver: ProviderDriverKind.make("codex"),
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: () => Effect.die("runs here never reach a provider"),
  } as ProviderAdapter.ProviderAdapterV2["Service"],
  textGeneration: {} as ProviderInstance["textGeneration"],
};

const makeIntegrationLayer = () => {
  const settingsLayer = ServerSettings.layerTest();
  const base = Layer.mergeAll(
    RuntimeLayer.layer,
    RuntimeLayer.layerEventSink,
    ThreadCommandExecutor.layer,
  ).pipe(
    Layer.provideMerge(Layer.merge(RuntimeLayer.layerProjectService, WorktreeSetupTracker.layer)),
    Layer.provide(
      Layer.mock(WorkspacePaths.WorkspacePaths)({
        normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
      }),
    ),
    Layer.provide(ProviderTurnStartServiceTestkit.layer),
    Layer.provide(
      Layer.mock(ProjectEnrichmentService.ProjectEnrichmentService)({
        getAvailable: () =>
          Effect.succeed({
            repositoryIdentity: null,
            faviconPath: null,
            repositoryIdentityResolved: false,
          }),
        invalidate: () => Effect.void,
      }),
    ),
    Layer.provide(McpSessionRegistryTestkit.layer),
    Layer.provide(McpProviderSessions.layer),
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provide(
      CheckpointStore.layer.pipe(
        Layer.provide(
          VcsDriverRegistry.layer.pipe(
            Layer.provide(VcsProcess.layer),
            Layer.provide(layerServerConfig),
            Layer.provide(layerPlatformTest),
          ),
        ),
      ),
    ),
    Layer.provide(layerServerConfig),
    Layer.provideMerge(settingsLayer),
    Layer.provide(ModelManifest.layerTest),
    Layer.provide(
      Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
        getInstance: (instanceId) =>
          Effect.succeed(instanceId === codex ? providerInstance : undefined),
        listInstances: Effect.succeed([providerInstance]),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.never,
      }),
    ),
    Layer.provide(layerPlatformTest),
  );

  const mcpLayer = OrchestratorMcpService.layer.pipe(
    Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
    Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
    Layer.provide(
      Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
    ),
    Layer.provide(
      Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
        list: () => Effect.succeed([]),
      }),
    ),
    Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
    Layer.provide(Layer.mock(RemoteDelegation.RemoteDelegation)({})),
    Layer.provide(
      Layer.mock(ScheduledTaskService.ScheduledTaskService)({
        list: () => Effect.succeed({ tasks: [] }),
      }),
    ),
    Layer.provideMerge(Layer.succeed(HostProcess.Environment, {})),
    Layer.provide(layerPlatformTest),
    Layer.provideMerge(base),
  );

  return mcpLayer;
};

const createThreadFixture = (suffix: string, options?: { readonly chat?: true }) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projects = yield* ProjectService.ProjectService;
    const projectId = ProjectId.make(`project:ts-${suffix}`);
    const threadId = ThreadId.make(`thread:ts-${suffix}`);
    yield* projects.create({
      commandId: CommandId.make(`create-proj:ts-${suffix}`),
      projectId,
      title: `Project ${suffix}`,
      workspaceRoot: `/workspace/ts-${suffix}`,
    });
    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`create-thread:ts-${suffix}`),
      threadId,
      projectId,
      title: `Thread ${suffix}`,
      modelSelection: { instanceId: codex, model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      ...(options?.chat === true ? { chat: true as const } : {}),
    });
    return { projectId, threadId };
  });

it.layer(makeIntegrationLayer())("t3_thread_send idleOnly and silent integration", (it) => {
  it.effect(
    "idleOnly skips cleanly when busy without creating message, run, queued turn, or receipt, then starts once idle",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        const { threadId } = yield* createThreadFixture("busy-then-idle");

        // Start an active run on the thread.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("cmd:user-start:busy"),
          threadId,
          messageId: MessageId.make("msg:user-start:busy"),
          text: "Active work",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });

        const skipped = yield* mcp.sendToThread(externalScope, {
          threadId,
          message: "Idle check",
          mode: "queue",
          idleOnly: true,
          clientRequestId: "req-idle-retry",
        });
        assert.strictEqual(skipped.delivery, "skipped");
        if (skipped.delivery === "skipped") {
          assert.strictEqual(skipped.reason, "live_run");
        }

        const during = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(during.runs, 1);
        assert.lengthOf(during.messages, 1);

        // Complete the active run; retrying with the exact same clientRequestId now starts cleanly.
        const activeRun = during.runs[0]!;
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make("ev:complete:busy"),
              type: "run.updated",
              threadId,
              runId: activeRun.id,
              providerInstanceId: codex,
              occurredAt: now,
              payload: { ...activeRun, status: "completed", completedAt: now },
            },
          ],
        });

        const started = yield* mcp.sendToThread(externalScope, {
          threadId,
          message: "Idle check",
          mode: "queue",
          idleOnly: true,
          clientRequestId: "req-idle-retry",
        });
        assert.strictEqual(started.delivery, "started");
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(after.runs, 2);
        assert.lengthOf(after.messages, 2);

        // Retrying the same clientRequestId after it started replays the accepted started run.
        const replayed = yield* mcp.sendToThread(externalScope, {
          threadId,
          message: "Idle check",
          mode: "queue",
          idleOnly: true,
          clientRequestId: "req-idle-retry",
        });
        assert.strictEqual(replayed.delivery, "started");
        if (started.delivery === "started" && replayed.delivery === "started") {
          assert.strictEqual(replayed.runId, started.runId);
        }
      }),
  );

  it.effect(
    "concurrent idleOnly sends race atomically under the thread lock: one starts, the other skips",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        const { threadId } = yield* createThreadFixture("atomic-race");

        const [first, second] = yield* Effect.all(
          [
            mcp.sendToThread(externalScope, {
              threadId,
              message: "Trigger A",
              idleOnly: true,
              silent: true,
              clientRequestId: "race-a",
            }),
            mcp.sendToThread(externalScope, {
              threadId,
              message: "Trigger B",
              idleOnly: true,
              silent: true,
              clientRequestId: "race-b",
            }),
          ],
          { concurrency: "unbounded" },
        );

        const deliveries = [first.delivery, second.delivery].toSorted();
        assert.deepStrictEqual(deliveries, ["skipped", "started"]);

        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(projection.runs, 1);
        assert.lengthOf(projection.messages, 1);
        assert.isTrue(isSilentTriggerMessageId(projection.messages[0]!.id));
        assert.strictEqual(projection.messages[0]!.createdBy, "agent");
      }),
  );

  it.effect("idleOnly skips cleanly when thread is archived, settled, or snoozed", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;

      // Archived
      const { threadId: archivedId } = yield* createThreadFixture("archived");
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("cmd:archive"),
        threadId: archivedId,
      });
      const archivedResult = yield* mcp.sendToThread(externalScope, {
        threadId: archivedId,
        message: "Should skip",
        idleOnly: true,
      });
      assert.strictEqual(archivedResult.delivery, "skipped");
      if (archivedResult.delivery === "skipped") {
        assert.strictEqual(archivedResult.reason, "archived");
      }

      // Settled
      const { threadId: settledId } = yield* createThreadFixture("settled");
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("cmd:settle"),
        threadId: settledId,
      });
      const settledResult = yield* mcp.sendToThread(externalScope, {
        threadId: settledId,
        message: "Should skip",
        idleOnly: true,
      });
      assert.strictEqual(settledResult.delivery, "skipped");
      if (settledResult.delivery === "skipped") {
        assert.strictEqual(settledResult.reason, "settled");
      }

      // Snoozed
      const { threadId: snoozedId } = yield* createThreadFixture("snoozed");
      const future = DateTime.add(yield* DateTime.now, { hours: 2 });
      yield* orchestrator.dispatch({
        type: "thread.snooze",
        commandId: CommandId.make("cmd:snooze"),
        threadId: snoozedId,
        snoozedUntil: DateTime.formatIso(future),
      });
      const snoozedResult = yield* mcp.sendToThread(externalScope, {
        threadId: snoozedId,
        message: "Should skip",
        idleOnly: true,
      });
      assert.strictEqual(snoozedResult.delivery, "skipped");
      if (snoozedResult.delivery === "skipped") {
        assert.strictEqual(snoozedResult.reason, "snoozed");
      }

      for (const id of [archivedId, settledId, snoozedId]) {
        const projection = yield* orchestrator.getThreadProjection(id);
        assert.lengthOf(projection.runs, 0);
        assert.lengthOf(projection.messages, 0);
      }
    }),
  );

  it.effect("rejects invalid idleOnly modes and dispatches silent system triggers cleanly", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const { threadId } = yield* createThreadFixture("silent-and-invalid");

      for (const mode of ["steer", "restart", "fyi"] as const) {
        const err = yield* Effect.flip(
          mcp.sendToThread(externalScope, {
            threadId,
            message: "Invalid",
            mode,
            idleOnly: true,
          }),
        );
        assert.strictEqual(err.code, "invalid_request");
      }

      const sent = yield* mcp.sendToThread(externalScope, {
        threadId,
        message: "Background trigger",
        mode: "queue",
        idleOnly: true,
        silent: true,
      });
      assert.strictEqual(sent.delivery, "started");
      if (sent.delivery === "started") {
        assert.isTrue(isSilentTriggerMessageId(sent.messageId));
      }

      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.lengthOf(projection.messages, 1);
      assert.strictEqual(projection.messages[0]!.createdBy, "agent");
      assert.isTrue(isSilentTriggerMessageId(projection.messages[0]!.id));
      assert.include(
        withMessageSenderNote(projection.messages[0]!, projection.messages[0]!.text),
        "not from the user typing in this chat.",
      );
      assert.isUndefined(projection.runs[0]!.explicitQueue);

      // Unconfigured silent FYI falls back cleanly to auto while preserving silent trigger provenance.
      const silentFyi = yield* mcp.sendToThread(externalScope, {
        threadId,
        message: "Silent note",
        mode: "fyi",
        silent: true,
      });
      assert.strictEqual(silentFyi.delivery, "queued");
      if (silentFyi.delivery === "queued") {
        assert.isTrue(isSilentTriggerMessageId(silentFyi.messageId));
      }
      const afterFyi = yield* orchestrator.getThreadProjection(threadId);
      assert.lengthOf(afterFyi.runs, 2);
      const fyiMessage = afterFyi.messages.find((msg) => msg.text === "Silent note");
      assert.isDefined(fyiMessage);
      assert.strictEqual(fyiMessage?.createdBy, "agent");
      assert.isTrue(isSilentTriggerMessageId(fyiMessage?.id));
    }),
  );

  it.effect("idleOnly skips cleanly with provider_disabled instead of failing", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const settings = yield* ServerSettings.ServerSettingsService;
      const { threadId } = yield* createThreadFixture("provider-disabled");

      yield* settings.updateSettings({
        providerInstances: {
          [codex]: { driver: ProviderDriverKind.make("codex"), enabled: false },
        },
      });
      try {
        const skipped = yield* mcp.sendToThread(externalScope, {
          threadId,
          message: "Should skip disabled provider",
          idleOnly: true,
        });
        assert.strictEqual(skipped.delivery, "skipped");
        if (skipped.delivery === "skipped") {
          assert.strictEqual(skipped.reason, "provider_disabled");
        }
        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(projection.runs, 0);
        assert.lengthOf(projection.messages, 0);
      } finally {
        yield* settings.updateSettings({
          providerInstances: {
            [codex]: { driver: ProviderDriverKind.make("codex"), enabled: true },
          },
        });
      }
    }),
  );

  it.effect("silent trigger sent to a t3:chat thread is hidden from Chat projections", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const { threadId } = yield* createThreadFixture("chat-silent", { chat: true });

      const sent = yield* mcp.sendToThread(externalScope, {
        threadId,
        message: "Silent chat wake",
        idleOnly: true,
        silent: true,
      });
      assert.strictEqual(sent.delivery, "started");

      const raw = yield* orchestrator.getThreadProjection(threadId);
      assert.lengthOf(raw.messages, 1);
      const chatFiltered = filterChatThreadProjection(raw);
      assert.lengthOf(chatFiltered.messages, 0);
      assert.lengthOf(chatFiltered.turnItems, 0);
      assert.lengthOf(chatFiltered.visibleTurnItems, 0);
    }),
  );

  it.effect(
    "suppresses unread-steer Stop system_notice for silent triggers while cancelling the steer item",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const { threadId } = yield* createThreadFixture("silent-steer-stop");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("cmd:user-start:silent-steer"),
          threadId,
          messageId: MessageId.make("msg:user-start:silent-steer"),
          text: "Active work",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        const before = yield* orchestrator.getThreadProjection(threadId);
        const run = before.runs[0]!;
        const userItem = before.turnItems.find((item) => item.type === "user_message")!;
        const userMessage = before.messages[0]!;
        if (userItem.type !== "user_message") throw new Error("expected user item");
        const silentId = silentTriggerMessageId(MessageId.make("msg:silent-steer"));
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make("ev:silent-steer:msg"),
              type: "message.updated",
              threadId,
              occurredAt: now,
              payload: {
                ...userMessage,
                id: silentId,
                text: "SECRET-SILENT-STEER",
                createdBy: "agent",
                creationSource: "mcp",
                runId: run.id,
              },
            },
            {
              id: EventId.make("ev:silent-steer:item"),
              type: "turn-item.updated",
              threadId,
              runId: run.id,
              providerInstanceId: codex,
              occurredAt: now,
              payload: {
                ...userItem,
                id: TurnItemId.make("item:silent-steer"),
                messageId: silentId,
                text: "SECRET-SILENT-STEER",
                createdBy: "agent",
                creationSource: "mcp",
                inputIntent: "steer",
                status: "pending",
                ordinal: userItem.ordinal + 1,
                completedAt: null,
              },
            },
          ],
        });
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("cmd:stop:silent-steer"),
          threadId,
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("cmd:user-next:silent-steer"),
          threadId,
          messageId: MessageId.make("msg:user-next:silent-steer"),
          text: "Next turn",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        const after = yield* orchestrator.getThreadProjection(threadId);
        const steerItem = after.turnItems.find(
          (item) => item.type === "user_message" && item.messageId === silentId,
        );
        assert.strictEqual(steerItem?.status, "cancelled");
        assert.isFalse(
          after.turnItems.some(
            (item) =>
              item.type === "system_notice" && JSON.stringify(item).includes("SECRET-SILENT-STEER"),
          ),
        );
      }),
  );

  it.effect(
    "idleOnly skips before queue reconciliation without starting existing queued runs or awaiting held worktrees",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        const sink = yield* EventSink.EventSinkV2;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;

        // 1) Existing queued run behind a completed run stays queued on idleOnly skip
        //    (does not invoke startNextQueuedRun before idleOnly check).
        const { threadId: queueThreadId } = yield* createThreadFixture("idle-only-no-reconcile");
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make("ev:idle-q-done"),
              type: "run.created",
              threadId: queueThreadId,
              runId: RunId.make("run:idle-q-done"),
              providerInstanceId: codex,
              occurredAt: now,
              payload: {
                ...makeRun("run:idle-q-done", "completed"),
                threadId: queueThreadId,
                ordinal: 1,
              },
            },
            {
              id: EventId.make("ev:idle-q-waiting"),
              type: "run.created",
              threadId: queueThreadId,
              runId: RunId.make("run:idle-q-waiting"),
              providerInstanceId: codex,
              occurredAt: now,
              payload: {
                ...makeRun("run:idle-q-waiting", "queued"),
                threadId: queueThreadId,
                ordinal: 2,
              },
            },
          ],
        });
        const skippedQueue = yield* mcp.sendToThread(externalScope, {
          threadId: queueThreadId,
          message: "Only if idle",
          idleOnly: true,
        });
        const afterQueue = yield* orchestrator.getThreadProjection(queueThreadId);
        assert.strictEqual(skippedQueue.delivery, "skipped");
        if (skippedQueue.delivery === "skipped") {
          assert.strictEqual(skippedQueue.reason, "queued_run");
        }
        assert.deepStrictEqual(
          afterQueue.runs.map((run) => run.status),
          ["completed", "queued"],
        );

        // 2) Active worktree preparation skips immediately with worktree_preparing without blocking.
        const { threadId: wtThreadId } = yield* createThreadFixture("idle-only-wt-held");
        const release = yield* tracker.holdWorkspace(wtThreadId);
        try {
          const skippedWt = yield* mcp.sendToThread(externalScope, {
            threadId: wtThreadId,
            message: "Probe while preparing",
            idleOnly: true,
          });
          assert.strictEqual(skippedWt.delivery, "skipped");
          if (skippedWt.delivery === "skipped") {
            assert.strictEqual(skippedWt.reason, "worktree_preparing");
          }
          const wtProj = yield* orchestrator.getThreadProjection(wtThreadId);
          assert.lengthOf(wtProj.runs, 0);
        } finally {
          yield* release;
        }
      }),
  );
});

describe("t3 thread send CLI flags (--idle-only, --silent)", () => {
  it.effect("forwards --idle-only and --silent and prints skipped outcome without waiting", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-send-flags-" });
      yield* persistServerRuntimeState({
        path: path.join(baseDir, "userdata", "server-runtime.json"),
        state: yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: 3_774,
        }),
      });
      const tid = ThreadId.make("thread-cli-send");
      const calls: Array<{ readonly tool: string; readonly args: Record<string, unknown> }> = [];
      using _session = vi.spyOn(McpBridge, "mcpToolSession").mockReturnValue(
        Effect.succeed({
          call: (tool, args) => {
            calls.push({ tool, args });
            if (tool === "t3_thread_wait") {
              return Effect.succeed({
                structuredContent: {
                  threadId: tid,
                  runId: RunId.make("run-active"),
                  status: "running",
                  timedOut: true,
                },
              });
            }
            if (tool === "t3_thread_send") {
              return Effect.succeed({
                structuredContent: {
                  threadId: tid,
                  delivery: "skipped",
                  reason: "live_run",
                },
              });
            }
            return Effect.die(`unexpected ${tool} call`);
          },
        }),
      );

      yield* Command.runWith(threadCommand, { version: "0.0.0" })([
        "send",
        tid,
        "Silent idle probe",
        "--idle-only",
        "--silent",
        "--wait",
        "--json",
        "--base-dir",
        baseDir,
      ]);

      const sendCall = calls.find((entry) => entry.tool === "t3_thread_send");
      assert.deepStrictEqual(sendCall?.args, {
        threadId: tid,
        message: "Silent idle probe",
        mode: "queue",
        idleOnly: true,
        silent: true,
      });
      const output = JSON.parse(String((yield* TestConsole.logLines).at(-1))) as {
        readonly threadId: string;
        readonly delivery: string;
        readonly reason: string;
      };
      assert.deepStrictEqual(output, {
        threadId: tid,
        delivery: "skipped",
        reason: "live_run",
      });

      // Without --json, prints plain "Skipped.".
      yield* Command.runWith(threadCommand, { version: "0.0.0" })([
        "send",
        tid,
        "Silent idle probe",
        "--idle-only",
        "--base-dir",
        baseDir,
      ]);
      assert.strictEqual(String((yield* TestConsole.logLines).at(-1)), "Skipped.");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          NetService.layer,
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3774" } })),
        ),
      ),
    ),
  );
});
