import { assert, describe, it } from "@effect/vitest";
import {
  CHAT_THREAD_TAG,
  WHILE_IDLE_COMPACTION_ID_PREFIX,
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  ContextHandoffId,
  EventId,
  MessageId,
  NodeId,
  PlanId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { MCP_APP_OUTPUT_KEY } from "@t3tools/shared/mcpApp";
import * as DateTime from "effect/DateTime";

import {
  filterChatThreadProjection,
  isChatVisibleDomainEvent,
  isChatVisibleMessage,
  isChatVisibleStoredEvent,
  isChatVisibleTurnItem,
  redactChatDomainEvent,
  redactChatThreadStreamItem,
  redactChatTurnItem,
} from "./ChatFilter.ts";

const now = DateTime.makeUnsafe("2026-12-03T00:00:00.000Z");
const threadId = ThreadId.make("thread:chat-filter");
const projectId = ProjectId.make("project:chat-filter");
const runId = RunId.make("run:chat-filter:1");
const nodeId = NodeId.make("node:chat-filter:1");
const instanceId = ProviderInstanceId.make("codex");
const providerThreadId = ProviderThreadId.make("pthread:1");
const providerTurnId = ProviderTurnId.make("pturn:1");

const baseItem = (id: string, ordinal = 1) => ({
  id: TurnItemId.make(id),
  threadId,
  runId,
  nodeId,
  providerThreadId,
  providerTurnId,
  nativeItemRef: null,
  parentItemId: null,
  ordinal,
  status: "completed" as const,
  title: null,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
});

const baseMessage = (
  id: string,
  overrides: Partial<OrchestrationV2ConversationMessage> = {},
): OrchestrationV2ConversationMessage => ({
  createdBy: "user",
  creationSource: "web",
  id: MessageId.make(id),
  threadId,
  runId,
  nodeId,
  role: "user",
  text: "hello",
  attachments: [],
  streaming: false,
  createdAt: now,
  updatedAt: now,
  ...overrides,
});

describe("ChatFilter", () => {
  it("filters visible vs hidden messages", () => {
    assert.isTrue(isChatVisibleMessage(baseMessage("msg:user-web")));
    assert.isTrue(isChatVisibleMessage(baseMessage("msg:user-mcp", { creationSource: "mcp" })));
    assert.isTrue(
      isChatVisibleMessage(
        baseMessage("msg:scheduled-agent", {
          createdBy: "agent",
          creationSource: "server",
          scheduledTaskId: ScheduledTaskId.make("task:1"),
        }),
      ),
    );
    assert.isTrue(
      isChatVisibleMessage(
        baseMessage("chat-reply:1", {
          role: "assistant",
          createdBy: "agent",
          creationSource: "mcp",
        }),
      ),
    );

    assert.isFalse(
      isChatVisibleMessage(
        baseMessage("msg:raw-assistant", {
          role: "assistant",
          createdBy: "agent",
          creationSource: "provider",
        }),
      ),
    );
    assert.isFalse(isChatVisibleMessage(baseMessage("msg:sys", { role: "system" })));
    assert.isFalse(
      isChatVisibleMessage(
        baseMessage("msg:idle-compact", {
          idleCompaction: "beforeCacheExpires",
          text: "/compact",
        }),
      ),
    );
    assert.isFalse(
      isChatVisibleMessage(
        baseMessage(`${WHILE_IDLE_COMPACTION_ID_PREFIX}1`, {
          text: "/compact",
        }),
      ),
    );
    assert.isFalse(
      isChatVisibleMessage(
        baseMessage("msg:cross-thread", {
          senderThreadId: ThreadId.make("thread:other"),
        }),
      ),
    );
    assert.isFalse(
      isChatVisibleMessage(
        baseMessage("msg:agent-wake", {
          createdBy: "agent",
          creationSource: "server",
        }),
      ),
    );
    assert.isFalse(
      isChatVisibleMessage(
        baseMessage("msg:system-created", {
          createdBy: "system",
          creationSource: "server",
        }),
      ),
    );
    assert.isFalse(
      isChatVisibleMessage(
        baseMessage("msg:delegated-completion", {
          delegatedCompletion: {
            parentRunId: runId,
            generation: 1,
            taskIds: [nodeId],
          },
        }),
      ),
    );
  });

  it("applies exact turn-item allowlist for snapshots and live transitions", () => {
    const htmlCard: OrchestrationV2TurnItem = {
      ...baseItem("ti:html"),
      type: "dynamic_tool",
      toolName: "html_render",
      viewedImagePath: "/secret/private.png",
      input: { secret: "INPUT_SENTINEL" },
      output: {
        htmlRender: { attachmentId: "att:html:1", title: "Chart", height: 320 },
        secretOutput: "OUTPUT_SENTINEL",
      },
    };
    const mcpCard: OrchestrationV2TurnItem = {
      ...baseItem("ti:mcp-app"),
      type: "dynamic_tool",
      toolName: "github.view_pr",
      input: { token: "SECRET_TOKEN" },
      output: {
        [MCP_APP_OUTPUT_KEY]: {
          attachmentId: "att:mcp:1",
          server: "github",
          tool: "view_pr",
          resourceUri: "ui://github/pr",
        },
        extra: "EXTRA_SENTINEL",
      },
    };
    const runningHtml: OrchestrationV2TurnItem = {
      ...htmlCard,
      id: TurnItemId.make("ti:html-running"),
      status: "running",
    };
    const genericTool: OrchestrationV2TurnItem = {
      ...baseItem("ti:chat-reply-tool"),
      type: "dynamic_tool",
      toolName: "mcp__t3-code__chat_reply",
      input: { text: "hi" },
      output: { ok: true, id: "chat-reply:1" },
    };

    assert.isTrue(isChatVisibleTurnItem(htmlCard));
    assert.isTrue(isChatVisibleTurnItem(mcpCard));
    assert.isFalse(isChatVisibleTurnItem(runningHtml));
    assert.isFalse(isChatVisibleTurnItem(runningHtml, { forLive: true }));
    assert.isFalse(isChatVisibleTurnItem(genericTool));
    assert.isFalse(isChatVisibleTurnItem(genericTool, { forLive: true }));

    assert.isTrue(
      isChatVisibleTurnItem({
        ...baseItem("turn-item:chat-reply:1"),
        type: "assistant_message",
        messageId: MessageId.make("chat-reply:1"),
        text: "published",
        streaming: false,
      }),
    );
    assert.isFalse(
      isChatVisibleTurnItem({
        ...baseItem("ti:raw-assistant"),
        type: "assistant_message",
        messageId: MessageId.make("msg:raw-assistant"),
        text: "private",
        streaming: false,
      }),
    );
    assert.isFalse(
      isChatVisibleTurnItem({
        ...baseItem("ti:mismatched-id"),
        type: "assistant_message",
        messageId: MessageId.make("chat-reply:1"),
        text: "mismatched",
        streaming: false,
      }),
    );

    const approvalPending: OrchestrationV2TurnItem = {
      ...baseItem("ti:approval"),
      status: "pending",
      type: "approval_request",
      requestId: RuntimeRequestId.make("req:1"),
      requestKind: "command",
      prompt: "Run command?",
    };
    const approvalCompleted: OrchestrationV2TurnItem = {
      ...approvalPending,
      status: "completed",
    };
    assert.isTrue(isChatVisibleTurnItem(approvalPending));
    assert.isFalse(isChatVisibleTurnItem(approvalCompleted));
    assert.isTrue(isChatVisibleTurnItem(approvalCompleted, { forLive: true }));

    const userInputPending: OrchestrationV2TurnItem = {
      ...baseItem("ti:user-input"),
      status: "pending",
      type: "user_input_request",
      requestId: RuntimeRequestId.make("req:2"),
      questions: [],
    };
    const userInputCompleted: OrchestrationV2TurnItem = {
      ...userInputPending,
      status: "completed",
      questionAnswer: {
        requestId: "req:2",
        answers: { q1: "Option A" },
        attachmentsByQuestionId: {},
      },
    };
    assert.isTrue(isChatVisibleTurnItem(userInputPending));
    assert.isTrue(isChatVisibleTurnItem(userInputCompleted));
    assert.isTrue(isChatVisibleTurnItem(userInputCompleted, { forLive: true }));
    assert.isFalse(isChatVisibleTurnItem({ ...userInputPending, status: "cancelled" }));
    assert.isTrue(
      isChatVisibleTurnItem({ ...userInputPending, status: "cancelled" }, { forLive: true }),
    );

    const secretWaiting: OrchestrationV2TurnItem = {
      ...baseItem("ti:secret"),
      status: "waiting",
      type: "secret_request",
      label: "API key",
      reason: "Needed for deploy",
      delivery: "file",
      secretStatus: "pending",
    };
    assert.isTrue(isChatVisibleTurnItem(secretWaiting));
    assert.isFalse(isChatVisibleTurnItem({ ...secretWaiting, status: "completed" }));
    assert.isTrue(
      isChatVisibleTurnItem({ ...secretWaiting, status: "completed" }, { forLive: true }),
    );

    const linkWaiting: OrchestrationV2TurnItem = {
      ...baseItem("ti:link"),
      status: "waiting",
      type: "link_request",
      reason: "Link peer machine",
      linkStatus: "pending",
      url: "https://example.test",
    };
    assert.isTrue(isChatVisibleTurnItem(linkWaiting));
    assert.isFalse(isChatVisibleTurnItem({ ...linkWaiting, status: "cancelled" }));
    assert.isTrue(
      isChatVisibleTurnItem({ ...linkWaiting, status: "cancelled" }, { forLive: true }),
    );

    const includedItems: ReadonlyArray<OrchestrationV2TurnItem> = [
      {
        ...baseItem("ti:compaction"),
        type: "compaction",
        driver: ProviderDriverKind.make("codex"),
      },
      {
        ...baseItem("ti:fork"),
        type: "fork",
        source: { type: "run", threadId, runId },
        targetThreadId: threadId,
      },
      {
        ...baseItem("ti:handoff"),
        type: "handoff",
        contextHandoffId: ContextHandoffId.make("ho:1"),
        fromProviderThreadIds: [providerThreadId],
        toProviderThreadId: providerThreadId,
        fromProviderInstanceIds: [instanceId],
        toProviderInstanceId: instanceId,
        strategy: "full_thread_summary",
      },
      {
        ...baseItem("ti:error"),
        status: "failed",
        type: "error",
        failure: {
          class: "provider_error",
          message: "Failed",
          code: null,
          retryable: false,
        },
      },
      {
        ...baseItem("ti:interrupt"),
        type: "run_interrupt_request",
        message: "Stopping",
      },
    ];
    for (const item of includedItems) {
      assert.isTrue(isChatVisibleTurnItem(item), `expected ${item.type} to be visible`);
    }

    const droppedItems: ReadonlyArray<OrchestrationV2TurnItem> = [
      { ...baseItem("ti:reasoning"), type: "reasoning", text: "secret thought", streaming: false },
      {
        ...baseItem("ti:cmd"),
        type: "command_execution",
        input: "cat /etc/passwd",
        output: "root",
      },
      { ...baseItem("ti:file"), type: "file_change", fileName: "secret.ts", diffStr: "+secret" },
      { ...baseItem("ti:fsearch"), type: "file_search", pattern: "*.env" },
      { ...baseItem("ti:wsearch"), type: "web_search", patterns: ["secret"] },
      {
        ...baseItem("ti:subagent"),
        type: "subagent",
        subagentId: nodeId,
        origin: "app_owned",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: instanceId,
        childThreadId: null,
        prompt: "secret prompt",
        result: "secret result",
      },
      {
        ...baseItem("ti:notif"),
        type: "notification",
        source: { kind: "command" },
        outcome: "completed",
        summary: "done",
        detail: "secret detail",
      },
      {
        ...baseItem("ti:cp"),
        type: "checkpoint",
        checkpointId: CheckpointId.make("cp:1"),
        scopeId: CheckpointScopeId.make("scope:1"),
        files: [],
      },
      {
        ...baseItem("ti:plan"),
        type: "proposed_plan",
        planId: PlanId.make("plan:1"),
        markdown: "# Private plan",
        streaming: false,
      },
      {
        ...baseItem("ti:todo"),
        type: "todo_list",
        planId: PlanId.make("plan:2"),
        steps: [],
      },
      {
        ...baseItem("ti:int-res"),
        type: "run_interrupt_result",
        message: "Stopped",
      },
      {
        ...baseItem("ti:sys-notice"),
        type: "system_notice",
        message: "Notice",
      },
    ];
    for (const item of droppedItems) {
      assert.isFalse(isChatVisibleTurnItem(item), `expected ${item.type} to be dropped`);
      assert.isFalse(
        isChatVisibleTurnItem(item, { forLive: true }),
        `expected ${item.type} to be dropped live`,
      );
    }
  });

  it("redacts allowed dynamic_tool cards without mutating cached wire objects", () => {
    const htmlCard: Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }> = {
      ...baseItem("ti:html-redact"),
      type: "dynamic_tool",
      toolName: "html_render",
      viewedImagePath: "/tmp/secret-image.png",
      input: { prompt: "PRIVATE_INPUT_SECRET" },
      output: {
        htmlRender: { attachmentId: "att:1", title: "Dashboard", height: 480 },
        extraPrivate: "PRIVATE_OUTPUT_SECRET",
      },
    };
    const event: OrchestrationV2DomainEvent = {
      id: EventId.make("ev:html"),
      threadId,
      occurredAt: now,
      type: "turn-item.updated",
      payload: htmlCard,
    };
    const streamItem = { kind: "event" as const, sequence: 7, event };
    const redactedStreamItem = redactChatThreadStreamItem(streamItem);
    assert.notStrictEqual(redactedStreamItem, streamItem);
    assert.notStrictEqual(redactedStreamItem.event, event);

    const serialized = JSON.stringify(redactedStreamItem);
    assert.notInclude(serialized, "PRIVATE_INPUT_SECRET");
    assert.notInclude(serialized, "PRIVATE_OUTPUT_SECRET");
    assert.notInclude(serialized, "/tmp/secret-image.png");
    assert.include(serialized, "att:1");
    assert.include(serialized, "Dashboard");

    assert.deepEqual(htmlCard.input, { prompt: "PRIVATE_INPUT_SECRET" });
    assert.equal(htmlCard.viewedImagePath, "/tmp/secret-image.png");
    assert.equal(
      (htmlCard.output as Record<string, unknown>).extraPrivate,
      "PRIVATE_OUTPUT_SECRET",
    );

    const reply: OrchestrationV2TurnItem = {
      ...baseItem("turn-item:chat-reply:keep"),
      type: "assistant_message",
      messageId: MessageId.make("chat-reply:keep"),
      text: "hello",
      streaming: false,
    };
    assert.strictEqual(redactChatTurnItem(reply), reply);
    const replyEvent: OrchestrationV2DomainEvent = {
      id: EventId.make("ev:reply"),
      threadId,
      occurredAt: now,
      type: "turn-item.updated",
      payload: reply,
    };
    assert.strictEqual(redactChatDomainEvent(replyEvent), replyEvent);
  });

  it("filters domain events while passing checkpoint, plan, run, and runtime-request metadata", () => {
    const stored = (event: OrchestrationV2DomainEvent): OrchestrationV2StoredEvent => ({
      sequence: 1,
      commandId: null,
      event,
    });

    const planEvent: OrchestrationV2DomainEvent = {
      id: EventId.make("ev:plan"),
      threadId,
      occurredAt: now,
      type: "plan.updated",
      payload: {
        id: PlanId.make("plan:1"),
        threadId,
        runId,
        nodeId,
        kind: "proposed_plan",
        status: "active",
        markdown: "# Keep plan metadata",
      },
    };
    const checkpointEvent: OrchestrationV2DomainEvent = {
      id: EventId.make("ev:cp"),
      threadId,
      occurredAt: now,
      type: "checkpoint.captured",
      payload: {
        id: CheckpointId.make("cp:1"),
        threadId,
        scopeId: CheckpointScopeId.make("scope:1"),
        runId,
        nodeId,
        parentCheckpointId: null,
        ordinalWithinScope: 1,
        appRunOrdinal: 1,
        ref: CheckpointRef.make("ref:1"),
        status: "ready",
        files: [],
        capturedAt: now,
      },
    };
    const hiddenReasoningEvent: OrchestrationV2DomainEvent = {
      id: EventId.make("ev:reason"),
      threadId,
      occurredAt: now,
      type: "turn-item.updated",
      payload: { ...baseItem("ti:r"), type: "reasoning", text: "secret", streaming: false },
    };
    const rawAssistantMsgEvent: OrchestrationV2DomainEvent = {
      id: EventId.make("ev:raw-msg"),
      threadId,
      occurredAt: now,
      type: "message.updated",
      payload: baseMessage("msg:raw", { role: "assistant", createdBy: "agent" }),
    };

    assert.isTrue(isChatVisibleDomainEvent(planEvent));
    assert.isTrue(isChatVisibleStoredEvent(stored(planEvent)));
    assert.isTrue(isChatVisibleDomainEvent(checkpointEvent));
    assert.isFalse(isChatVisibleDomainEvent(hiddenReasoningEvent));
    assert.isFalse(isChatVisibleStoredEvent(stored(hiddenReasoningEvent)));
    assert.isFalse(isChatVisibleDomainEvent(rawAssistantMsgEvent));
  });

  it("filterChatThreadProjection preserves shared identity and all non-message/item metadata", () => {
    const htmlCard: OrchestrationV2TurnItem = {
      ...baseItem("ti:html-proj", 2),
      type: "dynamic_tool",
      toolName: "html_render",
      viewedImagePath: "/secret/shot.png",
      input: { secret: "PROJ_INPUT_SECRET" },
      output: {
        htmlRender: { attachmentId: "att:proj", title: "Report", height: 240 },
        extra: "PROJ_OUT_SECRET",
      },
    };
    const hiddenCmd: OrchestrationV2TurnItem = {
      ...baseItem("ti:cmd-proj", 1),
      type: "command_execution",
      input: "rm -rf /secret",
      output: "CMD_SECRET",
    };
    const planArtifact = {
      id: PlanId.make("plan:keep"),
      threadId,
      runId,
      nodeId,
      kind: "proposed_plan" as const,
      status: "active" as const,
      markdown: "# Plan stays intact",
    };
    const checkpoint = {
      id: CheckpointId.make("cp:keep"),
      threadId,
      scopeId: CheckpointScopeId.make("scope:keep"),
      runId,
      nodeId,
      parentCheckpointId: null,
      ordinalWithinScope: 1,
      appRunOrdinal: 1,
      ref: CheckpointRef.make("ref:keep"),
      status: "ready" as const,
      files: [],
      capturedAt: now,
    };
    const projection: OrchestrationV2ThreadProjection = {
      thread: {
        createdBy: "user",
        creationSource: "web",
        id: threadId,
        projectId,
        title: "Chat",
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "gpt-5.1-codex" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        tags: [CHAT_THREAD_TAG],
        activeProviderThreadId: providerThreadId,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
      runs: [],
      attempts: [],
      nodes: [],
      subagents: [],
      providerSessions: [],
      providerThreads: [],
      providerTurns: [],
      runtimeRequests: [],
      messages: [
        baseMessage("msg:user-1"),
        baseMessage("msg:raw-assistant", { role: "assistant", createdBy: "agent" }),
        baseMessage("chat-reply:1", { role: "assistant", createdBy: "agent" }),
      ],
      plans: [planArtifact],
      turnItems: [hiddenCmd, htmlCard],
      checkpointScopes: [],
      checkpoints: [checkpoint],
      contextHandoffs: [],
      contextTransfers: [],
      visibleTurnItems: [
        {
          position: 0,
          visibility: "local",
          sourceThreadId: threadId,
          sourceItemId: hiddenCmd.id,
          item: hiddenCmd,
        },
        {
          position: 1,
          visibility: "local",
          sourceThreadId: threadId,
          sourceItemId: htmlCard.id,
          item: htmlCard,
        },
      ],
      updatedAt: now,
    };

    const filtered = filterChatThreadProjection(projection);
    assert.deepEqual(
      filtered.messages.map((m) => m.id),
      [MessageId.make("msg:user-1"), MessageId.make("chat-reply:1")],
    );
    assert.equal(filtered.turnItems.length, 1);
    assert.equal(filtered.visibleTurnItems.length, 1);
    assert.equal(filtered.visibleTurnItems[0]?.position, 0);
    assert.strictEqual(filtered.turnItems[0], filtered.visibleTurnItems[0]?.item);
    assert.notInclude(JSON.stringify(filtered.turnItems), "PROJ_INPUT_SECRET");
    assert.notInclude(JSON.stringify(filtered.turnItems), "PROJ_OUT_SECRET");
    assert.deepEqual(filtered.plans, [planArtifact]);
    assert.deepEqual(filtered.checkpoints, [checkpoint]);

    const classic: OrchestrationV2ThreadProjection = {
      ...projection,
      thread: { ...projection.thread, tags: [] },
    };
    assert.strictEqual(filterChatThreadProjection(classic), classic);
  });
});
