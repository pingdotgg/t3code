import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  TOOL_STOPPED_AWAITING_APPROVAL,
  type OrchestrationV2AppThread,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2PlanStep,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  makeSubagentChildThread,
  makeSubagentConversationArtifacts,
  subagentThreadTitle,
} from "@t3tools/provider-core/server/subagentProjection";
import { appendGeneratedImageEmbeds } from "@t3tools/shared/generatedImageMarkdown";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { COPILOT_PROVIDER, type CopilotEventOf } from "./sdk.ts";
import {
  copilotBackgroundShell,
  copilotSavedImages,
  copilotToolFailed,
  copilotToolItem,
  type CopilotItemBase,
  type CopilotToolCall,
} from "./toolItems.ts";

type Status = "running" | "completed" | "interrupted" | "failed" | "cancelled";

interface TextSegment {
  readonly kind: "assistant" | "reasoning";
  readonly nativeItemId: string;
  readonly ordinal: number;
  readonly startedAt: DateTime.Utc;
  text: string;
  emittedNode: boolean;
  closed: boolean;
  dirty: boolean;
}

interface ActiveTool {
  readonly nativeItemId: string;
  readonly ordinal: number;
  readonly startedAt: DateTime.Utc;
  readonly start: CopilotToolCall["start"];
  proposedDiff?: string;
  /** Stop found its approval unanswered, so it never ran. */
  stoppedAwaitingApproval?: boolean;
  streamedOutput: string;
}

/** Where one agent's output lands: the run itself, or a subagent's own thread. */
export interface CopilotLane {
  /** Prefixes item ids, since some models number their tool calls from zero in every turn. */
  readonly key: string;
  readonly threadId: ThreadId;
  readonly runId: OrchestrationV2ExecutionNode["runId"];
  readonly rootNodeId: OrchestrationV2ExecutionNode["rootNodeId"];
  readonly providerThreadId: OrchestrationV2ProviderThread["id"] | null;
  readonly providerTurnId: OrchestrationV2ProviderTurn["id"] | null;
  readonly ordinalBase: number;
  readonly ordinals: Map<string, number>;
  readonly text: Map<string, TextSegment>;
  readonly tools: Map<string, ActiveTool>;
  /** Tools finished in this lane; a late event must not reopen them. */
  readonly finishedTools: Set<string>;
  /** Files Copilot saved its generated pictures to, shown under the last message. */
  readonly images: Set<string>;
  lastMessage: string | null;
}

export interface CopilotSubagent {
  task: OrchestrationV2Subagent;
  readonly agentId: string;
  readonly background: boolean;
  /** Given more work after it finished, which Copilot reports only through its task list. */
  readonly reopened: boolean;
  /** The lane whose run launched it, kept because a background agent outlives its turn. */
  readonly parent: CopilotLane;
  readonly lane: CopilotLane;
  readonly turnItemId: OrchestrationV2TurnItem["id"];
  readonly ordinal: number;
}

// The result carries the whole output; this only covers a command that ends without one.
const MAX_STREAMED_OUTPUT_CHARS = 64 * 1024;

export const makeLane = (
  input: Pick<
    CopilotLane,
    | "key"
    | "threadId"
    | "runId"
    | "rootNodeId"
    | "providerThreadId"
    | "providerTurnId"
    | "ordinalBase"
  >,
): CopilotLane => ({
  ...input,
  ordinals: new Map(),
  text: new Map(),
  tools: new Map(),
  finishedTools: new Set(),
  images: new Set(),
  lastMessage: null,
});

export function laneOrdinal(lane: CopilotLane, nativeItemId: string): number {
  const existing = lane.ordinals.get(nativeItemId);
  if (existing !== undefined) return existing;
  const ordinal = lane.ordinalBase + lane.ordinals.size + 1;
  lane.ordinals.set(nativeItemId, ordinal);
  return ordinal;
}

export const nativeRef = (nativeId: string, strength: "strong" | "weak" = "strong") => ({
  driver: COPILOT_PROVIDER,
  nativeId,
  strength,
});

export function makeCopilotProjection(options: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly emit: (event: ProviderAdapter.ProviderAdapterEvent) => Effect.Effect<void>;
}) {
  const { emit, idAllocator } = options;
  const derived = (nativeItemId: string) => ({ driver: COPILOT_PROVIDER, nativeItemId });

  const itemBase = (input: {
    readonly lane: CopilotLane;
    readonly nativeItemId: string;
    readonly nodeId: OrchestrationV2ExecutionNode["id"];
    readonly ordinal: number;
    readonly status: Status;
    readonly startedAt: DateTime.Utc;
    readonly now: DateTime.Utc;
  }): CopilotItemBase => ({
    id: idAllocator.derive.turnItemFromProviderItem(derived(input.nativeItemId)),
    threadId: input.lane.threadId,
    runId: input.lane.runId,
    nodeId: input.nodeId,
    providerThreadId: input.lane.providerThreadId,
    providerTurnId: input.lane.providerTurnId,
    nativeItemRef: nativeRef(input.nativeItemId),
    parentItemId: null,
    ordinal: input.ordinal,
    status: input.status,
    title: null,
    startedAt: input.startedAt,
    completedAt: input.status === "running" ? null : input.now,
    updatedAt: input.now,
  });

  /** Commands still running after their tool call returned, by shell. They can outlive the turn. */
  const backgroundCommands = new Map<
    string,
    { readonly lane: CopilotLane; readonly tool: ActiveTool }
  >();

  const emitNode = (
    lane: CopilotLane,
    input: Pick<OrchestrationV2ExecutionNode, "id" | "kind" | "status" | "startedAt"> & {
      readonly nativeItemId: string;
      readonly completedAt: DateTime.Utc | null;
      readonly runtimeRequestId?: OrchestrationV2ExecutionNode["runtimeRequestId"];
    },
  ) =>
    emit({
      type: "node.updated",
      driver: COPILOT_PROVIDER,
      node: {
        id: input.id,
        threadId: lane.threadId,
        runId: lane.runId,
        parentNodeId: lane.rootNodeId,
        rootNodeId: lane.rootNodeId,
        kind: input.kind,
        status: input.status,
        countsForRun: false,
        providerThreadId: lane.providerThreadId,
        providerTurnId: lane.providerTurnId,
        nativeItemRef: nativeRef(input.nativeItemId),
        runtimeRequestId: input.runtimeRequestId ?? null,
        checkpointScopeId: null,
        startedAt: input.startedAt,
        completedAt: input.completedAt,
      },
    });

  const emitItem = (turnItem: OrchestrationV2TurnItem) =>
    emit({ type: "turn_item.updated", driver: COPILOT_PROVIDER, turnItem });

  const writeText = Effect.fnUntraced(function* (lane: CopilotLane, segment: TextSegment) {
    segment.dirty = false;
    if (segment.text.length === 0) return;
    const { nativeItemId, text, closed } = segment;
    const now = yield* DateTime.now;
    const nodeId = idAllocator.derive.nodeFromProviderItem(derived(nativeItemId));
    // The node carries no text, so it changes only when the segment opens and closes.
    if (closed || !segment.emittedNode) {
      segment.emittedNode = true;
      yield* emitNode(lane, {
        id: nodeId,
        nativeItemId,
        kind: segment.kind === "assistant" ? "assistant_message" : "reasoning",
        status: closed ? "completed" : "running",
        startedAt: segment.startedAt,
        completedAt: closed ? now : null,
      });
    }
    const base = itemBase({
      lane,
      nativeItemId,
      nodeId,
      ordinal: segment.ordinal,
      status: closed ? "completed" : "running",
      startedAt: segment.startedAt,
      now,
    });
    if (segment.kind === "reasoning") {
      return yield* emitItem({ ...base, type: "reasoning", text, streaming: !closed });
    }
    const messageId = idAllocator.derive.messageFromProviderItem(derived(nativeItemId));
    yield* emit({
      type: "message.updated",
      driver: COPILOT_PROVIDER,
      message: {
        createdBy: "agent",
        creationSource: "provider",
        id: messageId,
        threadId: lane.threadId,
        runId: lane.runId,
        nodeId,
        role: "assistant",
        text,
        attachments: [],
        streaming: !closed,
        createdAt: segment.startedAt,
        updatedAt: now,
      },
    });
    yield* emitItem({ ...base, type: "assistant_message", messageId, text, streaming: !closed });
  });

  const openText = Effect.fnUntraced(function* (
    lane: CopilotLane,
    kind: TextSegment["kind"],
    id: string,
  ) {
    const nativeItemId = `${lane.key}:${kind}:${id}`;
    const existing = lane.text.get(nativeItemId);
    if (existing !== undefined) return existing;
    const segment: TextSegment = {
      kind,
      nativeItemId,
      ordinal: laneOrdinal(lane, nativeItemId),
      startedAt: yield* DateTime.now,
      text: "",
      emittedNode: false,
      closed: false,
      dirty: false,
    };
    lane.text.set(nativeItemId, segment);
    return segment;
  });

  const closeText = Effect.fnUntraced(function* (lane: CopilotLane, kind?: TextSegment["kind"]) {
    for (const segment of lane.text.values()) {
      if (segment.closed || (kind !== undefined && segment.kind !== kind)) continue;
      segment.closed = true;
      yield* writeText(lane, segment);
    }
  });

  /** Returns a flush to run later when the chunk was held back to coalesce it with the next ones. */
  const appendText = Effect.fnUntraced(function* (
    lane: CopilotLane,
    kind: TextSegment["kind"],
    id: string,
    chunk: string,
  ) {
    if (chunk.length === 0) return undefined;
    // The model has moved on to its answer; Copilot repeats the reasoning only after it.
    if (kind === "assistant") yield* closeText(lane, "reasoning");
    const segment = yield* openText(lane, kind, id);
    if (segment.closed) return undefined;
    segment.text += chunk;
    if (segment.dirty) return undefined;
    if (!segment.emittedNode) {
      yield* writeText(lane, segment);
      return undefined;
    }
    segment.dirty = true;
    return Effect.suspend(() =>
      segment.dirty && !segment.closed ? writeText(lane, segment) : Effect.void,
    );
  });

  const completeText = Effect.fnUntraced(function* (
    lane: CopilotLane,
    kind: TextSegment["kind"],
    id: string,
    text: string,
  ) {
    if (kind === "assistant") {
      yield* closeText(lane, "reasoning");
      if (text.trim().length > 0) lane.lastMessage = text;
    }
    if (text.length === 0 && !lane.text.has(`${lane.key}:${kind}:${id}`)) return;
    const segment = yield* openText(lane, kind, id);
    if (segment.closed && (text.length === 0 || segment.text === text)) return;
    segment.closed = true;
    if (text.length > 0) segment.text = text;
    yield* writeText(lane, segment);
  });

  const writeTool = Effect.fnUntraced(function* (
    lane: CopilotLane,
    tool: ActiveTool,
    status: Status,
    complete?: CopilotToolCall["complete"],
  ) {
    const now = yield* DateTime.now;
    const nodeId = idAllocator.derive.nodeFromProviderItem(derived(tool.nativeItemId));
    yield* emitNode(lane, {
      id: nodeId,
      nativeItemId: tool.nativeItemId,
      kind: "tool_call",
      status,
      startedAt: tool.startedAt,
      completedAt: status === "running" ? null : now,
    });
    const item = copilotToolItem(itemBase({ ...tool, lane, nodeId, status, now }), {
      start: tool.start,
      complete,
      proposedDiff: tool.proposedDiff,
      streamedOutput: tool.streamedOutput,
    });
    yield* emitItem(
      status === "interrupted" && tool.stoppedAwaitingApproval === true
        ? { ...item, toolNonExecutionKind: TOOL_STOPPED_AWAITING_APPROVAL }
        : item,
    );
  });

  const startTool = Effect.fnUntraced(function* (
    lane: CopilotLane,
    start: CopilotToolCall["start"],
  ) {
    if (lane.tools.has(start.toolCallId) || lane.finishedTools.has(start.toolCallId)) return;
    yield* closeText(lane);
    const nativeItemId = `${lane.key}:${start.toolCallId}`;
    const tool: ActiveTool = {
      nativeItemId,
      ordinal: laneOrdinal(lane, nativeItemId),
      startedAt: yield* DateTime.now,
      start,
      streamedOutput: "",
    };
    lane.tools.set(start.toolCallId, tool);
    yield* writeTool(lane, tool, "running");
  });

  /** A tool with output already ran and is asking again, so it stays unmarked. */
  const markStoppedAwaitingApproval = (lane: CopilotLane, toolCallId: string) => {
    const tool = lane.tools.get(toolCallId);
    if (tool !== undefined && tool.streamedOutput.length === 0) tool.stoppedAwaitingApproval = true;
  };

  /** Shows an edit while the user decides whether to allow it. */
  const proposeEdit = Effect.fnUntraced(function* (
    lane: CopilotLane,
    toolCallId: string,
    diff: string,
  ) {
    const tool = lane.tools.get(toolCallId);
    if (tool === undefined) return;
    tool.proposedDiff = diff;
    yield* writeTool(lane, tool, "running");
  });

  const completeTool = Effect.fnUntraced(function* (
    lane: CopilotLane,
    complete: CopilotEventOf<"tool.execution_complete">["data"],
  ) {
    const tool = lane.tools.get(complete.toolCallId);
    if (tool === undefined) return;
    lane.tools.delete(complete.toolCallId);
    lane.finishedTools.add(complete.toolCallId);
    const shell = copilotBackgroundShell(complete);
    if (shell !== undefined) {
      backgroundCommands.set(shell, { lane, tool });
      return;
    }
    for (const path of copilotSavedImages(complete)) lane.images.add(path);
    const failed = copilotToolFailed({ start: tool.start, complete, streamedOutput: "" });
    yield* writeTool(lane, tool, failed ? "failed" : "completed", complete);
  });

  /** The item of the call that started a shell, while its command is still running. */
  const backgroundCommandItem = (shell: string) => backgroundCommands.get(shell)?.tool.nativeItemId;

  const appendBackgroundOutput = Effect.fnUntraced(function* (toolCallId: string, chunk: string) {
    for (const { lane, tool } of backgroundCommands.values()) {
      if (tool.start.toolCallId !== toolCallId) continue;
      return yield* appendOutput(lane, tool, chunk);
    }
  });

  const settleBackgroundCommand = Effect.fnUntraced(function* (
    shell: string,
    end: {
      readonly exitCode?: number | undefined;
      readonly interrupted?: boolean;
      readonly failed?: boolean;
    },
  ) {
    const command = backgroundCommands.get(shell);
    if (command === undefined) return;
    backgroundCommands.delete(shell);
    const { lane, tool } = command;
    const complete = {
      toolCallId: tool.start.toolCallId,
      success: end.failed !== true,
      ...(end.exitCode === undefined ? {} : { shellExecution: { exitCode: end.exitCode } }),
    };
    yield* writeTool(
      lane,
      tool,
      end.interrupted === true
        ? "interrupted"
        : copilotToolFailed({ start: tool.start, complete, streamedOutput: "" })
          ? "failed"
          : "completed",
      complete,
    );
  });

  const appendToolOutput = (lane: CopilotLane, toolCallId: string, chunk: string) => {
    const tool = lane.tools.get(toolCallId);
    return tool === undefined
      ? appendBackgroundOutput(toolCallId, chunk)
      : appendOutput(lane, tool, chunk);
  };

  const appendOutput = Effect.fnUntraced(function* (
    lane: CopilotLane,
    tool: ActiveTool,
    chunk: string,
  ) {
    tool.streamedOutput = (tool.streamedOutput + chunk).slice(-MAX_STREAMED_OUTPUT_CHARS);
    yield* emit({
      type: "command_output.delta",
      driver: COPILOT_PROVIDER,
      threadId: lane.threadId,
      itemId: idAllocator.derive.turnItemFromProviderItem(derived(tool.nativeItemId)),
      chunk,
    });
  });

  const showImages = Effect.fnUntraced(function* (lane: CopilotLane) {
    if (lane.images.size === 0) return;
    const segment =
      [...lane.text.values()].findLast(({ kind }) => kind === "assistant") ??
      (yield* openText(lane, "assistant", "images"));
    const text = appendGeneratedImageEmbeds(segment.text, lane.images);
    lane.images.clear();
    if (text === segment.text) return;
    segment.text = text;
    segment.closed = true;
    yield* writeText(lane, segment);
  });

  /** Ends whatever a lane left open once its agent stopped. */
  const settleLane = Effect.fnUntraced(function* (
    lane: CopilotLane,
    status: Exclude<Status, "running">,
  ) {
    yield* closeText(lane);
    yield* showImages(lane);
    for (const [toolCallId, tool] of lane.tools) {
      lane.finishedTools.add(toolCallId);
      // Without a completion event the outcome is unknown.
      yield* writeTool(lane, tool, status === "completed" ? "interrupted" : status);
    }
    lane.tools.clear();
  });

  const emitNotice = Effect.fnUntraced(function* (
    lane: CopilotLane,
    id: string,
    message: string,
    level: "info" | "warning" = "warning",
  ) {
    const now = yield* DateTime.now;
    const nativeItemId = `${lane.key}:notice:${id}`;
    yield* emitItem({
      ...itemBase({
        lane,
        nativeItemId,
        nodeId: lane.rootNodeId,
        ordinal: laneOrdinal(lane, nativeItemId),
        status: "completed",
        startedAt: now,
        now,
      }),
      type: "system_notice",
      level,
      message,
    });
  });

  const emitCompaction = Effect.fnUntraced(function* (
    lane: CopilotLane,
    { id, startedAt }: { readonly id: string; readonly startedAt: DateTime.Utc },
    status: Status,
    result?: CopilotEventOf<"session.compaction_complete">["data"],
  ) {
    const now = yield* DateTime.now;
    const nativeItemId = `${lane.key}:compaction:${id}`;
    const summary = status === "failed" ? result?.error : result?.summaryContent;
    yield* emitItem({
      ...itemBase({
        lane,
        nativeItemId,
        nodeId: lane.rootNodeId,
        ordinal: laneOrdinal(lane, nativeItemId),
        status,
        startedAt,
        now,
      }),
      type: "compaction",
      driver: COPILOT_PROVIDER,
      ...(summary === undefined ? {} : { summary }),
      ...(result?.preCompactionTokens === undefined
        ? {}
        : { beforeTokenCount: result.preCompactionTokens }),
      ...(result?.postCompactionTokens === undefined
        ? {}
        : { afterTokenCount: result.postCompactionTokens }),
    });
  });

  const emitPlan = Effect.fnUntraced(function* (
    lane: CopilotLane,
    id: string,
    startedAt: DateTime.Utc,
    content:
      | { readonly kind: "proposed_plan"; readonly markdown: string }
      | { readonly kind: "todo_list"; readonly steps: ReadonlyArray<OrchestrationV2PlanStep> },
    planId: Extract<OrchestrationV2TurnItem, { readonly type: "todo_list" }>["planId"],
  ) {
    const now = yield* DateTime.now;
    const nativeItemId = `${lane.key}:${content.kind}:${id}`;
    const nodeId = idAllocator.derive.nodeFromProviderItem(derived(nativeItemId));
    yield* emitNode(lane, {
      id: nodeId,
      nativeItemId,
      kind: content.kind === "todo_list" ? "todo_list" : "plan",
      status: "completed",
      startedAt,
      completedAt: now,
    });
    const plan = {
      id: planId,
      threadId: lane.threadId,
      runId: lane.runId,
      nodeId,
      status: "active" as const,
    };
    const base = itemBase({
      lane,
      nativeItemId,
      nodeId,
      ordinal: laneOrdinal(lane, nativeItemId),
      status: "completed",
      startedAt,
      now,
    });
    if (content.kind === "todo_list") {
      const steps = [...content.steps];
      yield* emit({
        type: "plan.updated",
        driver: COPILOT_PROVIDER,
        plan: { ...plan, kind: "todo_list", steps },
      });
      return yield* emitItem({ ...base, type: "todo_list", planId, steps });
    }
    const { markdown } = content;
    yield* emit({
      type: "plan.updated",
      driver: COPILOT_PROVIDER,
      plan: { ...plan, kind: "proposed_plan", markdown },
    });
    yield* emitItem({ ...base, type: "proposed_plan", planId, markdown, streaming: false });
  });

  const writeSubagent = Effect.fnUntraced(function* (subagent: CopilotSubagent) {
    const { task, parent, lane } = subagent;
    const nativeTaskId = subagent.agentId;
    yield* emitNode(parent, {
      id: task.id,
      nativeItemId: nativeTaskId,
      kind: "subagent",
      status: task.status,
      startedAt: task.startedAt,
      completedAt: task.completedAt,
    });
    // Emit before child records so the resumed run can adopt the child thread.
    yield* emit({ type: "subagent.updated", driver: COPILOT_PROVIDER, subagent: task });
    yield* emit({
      type: "node.updated",
      driver: COPILOT_PROVIDER,
      node: {
        id: lane.rootNodeId,
        threadId: lane.threadId,
        runId: null,
        parentNodeId: null,
        rootNodeId: lane.rootNodeId,
        kind: "root_turn",
        status: task.status,
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: task.nativeTaskRef,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: task.startedAt,
        completedAt: task.completedAt,
      },
    });
    yield* emitItem({
      id: subagent.turnItemId,
      threadId: parent.threadId,
      runId: parent.runId,
      nodeId: task.id,
      providerThreadId: parent.providerThreadId,
      providerTurnId: parent.providerTurnId,
      nativeItemRef: task.nativeTaskRef,
      parentItemId: null,
      ordinal: subagent.ordinal,
      status: task.status,
      title: task.title,
      startedAt: task.startedAt,
      completedAt: task.completedAt,
      updatedAt: task.updatedAt,
      type: "subagent",
      subagentId: task.id,
      origin: task.origin,
      driver: task.driver,
      providerInstanceId: task.providerInstanceId,
      childThreadId: lane.threadId,
      prompt: task.prompt,
      result: task.result,
    });
  });

  const emitPrompt = Effect.fnUntraced(function* (
    parent: CopilotLane,
    lane: CopilotLane,
    promptId: string,
    text: string,
    ordinal: number,
  ) {
    const prompt = makeSubagentConversationArtifacts({
      senderThreadId: parent.threadId,
      messageId: idAllocator.derive.messageFromProviderItem(derived(promptId)),
      turnItemId: idAllocator.derive.turnItemFromProviderItem(derived(promptId)),
      threadId: lane.threadId,
      rootNodeId: lane.rootNodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: nativeRef(promptId, "weak"),
      role: "user",
      text,
      ordinal,
      now: yield* DateTime.now,
    });
    yield* emit({ type: "message.updated", driver: COPILOT_PROVIDER, message: prompt.message });
    yield* emitItem(prompt.turnItem);
  });

  const startSubagent = Effect.fnUntraced(function* (input: {
    readonly parent: CopilotLane & { readonly runId: NonNullable<CopilotLane["runId"]> };
    readonly parentThread: OrchestrationV2AppThread;
    readonly modelSelection: ModelSelection;
    readonly nativeThreadId: string;
    readonly agentId: string;
    readonly background: boolean;
    readonly toolCallId: string;
    readonly title: string | null;
    readonly prompt: string;
    readonly model: string | null;
  }) {
    const { parent, agentId } = input;
    const now = yield* DateTime.now;
    const nativeItemId = `${agentId}:${input.toolCallId}`;
    const nodeId = idAllocator.derive.nodeFromProviderItem(derived(nativeItemId));
    const rootNodeId = idAllocator.derive.nodeFromProviderItem(
      derived(`${nativeItemId}:child-root`),
    );
    const childThreadId = idAllocator.derive.subagentThread({
      driver: COPILOT_PROVIDER,
      nativeThreadId: `${input.nativeThreadId}:${nativeItemId}`,
    });
    const ordinal = laneOrdinal(parent, nativeItemId);
    const subagent: CopilotSubagent = {
      agentId,
      background: input.background,
      reopened: false,
      parent,
      ordinal,
      turnItemId: idAllocator.derive.turnItemFromProviderItem(derived(nativeItemId)),
      lane: makeLane({
        key: nativeItemId,
        threadId: childThreadId,
        runId: null,
        rootNodeId,
        providerThreadId: null,
        providerTurnId: null,
        ordinalBase: 100,
      }),
      task: {
        id: nodeId,
        threadId: parent.threadId,
        runId: parent.runId,
        parentNodeId: parent.rootNodeId,
        origin: "provider_native",
        createdBy: "agent",
        driver: COPILOT_PROVIDER,
        providerInstanceId: input.modelSelection.instanceId,
        providerThreadId: null,
        childThreadId,
        nativeTaskRef: nativeRef(agentId),
        prompt: input.prompt,
        title: input.title,
        model: input.model,
        status: "running",
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    };
    yield* closeText(parent);
    yield* emit({
      type: "app_thread.created",
      driver: COPILOT_PROVIDER,
      appThread: makeSubagentChildThread({
        parentThread: input.parentThread,
        childThreadId,
        parentNodeId: nodeId,
        activeProviderThreadId: null,
        providerInstanceId: input.modelSelection.instanceId,
        modelSelection: input.modelSelection,
        title: subagentThreadTitle({
          parentTitle: input.parentThread.title,
          title: input.title,
          prompt: input.prompt,
          ordinal,
        }),
        now,
        createdBy: "agent",
        creationSource: "provider",
      }),
    });
    yield* emitPrompt(parent, subagent.lane, `${nativeItemId}:prompt`, input.prompt, 100);
    yield* writeSubagent(subagent);
    return subagent;
  });

  const setSubagentModel = (subagent: CopilotSubagent, model: string) => {
    subagent.task = { ...subagent.task, model };
    return writeSubagent(subagent);
  };

  /** Continues a finished agent in its own thread, for the work `prompt` gives it. */
  const reopenSubagent = Effect.fnUntraced(function* (
    finished: CopilotSubagent,
    parent: CopilotLane,
    promptEventId: string,
    prompt: string,
  ) {
    const key = `${finished.lane.key}:${promptEventId}`;
    const now = yield* DateTime.now;
    const subagent: CopilotSubagent = {
      ...finished,
      parent,
      background: true,
      reopened: true,
      // The new work can number its tool calls from zero again, but follows the old in order.
      lane: { ...makeLane({ ...finished.lane, key }), ordinals: finished.lane.ordinals },
      task: {
        ...finished.task,
        runId: parent.runId,
        parentNodeId: parent.rootNodeId,
        status: "running",
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    };
    // Adopts the child into the new run, which drops the prompt if it arrives first.
    yield* writeSubagent(subagent);
    const promptId = `${key}:prompt`;
    yield* emitPrompt(
      subagent.parent,
      subagent.lane,
      promptId,
      prompt,
      laneOrdinal(subagent.lane, promptId),
    );
    return subagent;
  });

  const settleSubagent = Effect.fnUntraced(function* (
    subagent: CopilotSubagent,
    status: Exclude<Status, "running">,
    failure?: string,
  ) {
    if (subagent.task.completedAt !== null) return;
    const now = yield* DateTime.now;
    yield* settleLane(subagent.lane, status);
    subagent.task = {
      ...subagent.task,
      status,
      result:
        (status === "failed" ? failure : undefined) ?? subagent.lane.lastMessage ?? failure ?? null,
      completedAt: now,
      updatedAt: now,
    };
    yield* writeSubagent(subagent);
  });

  return {
    appendText,
    completeText,
    startTool,
    proposeEdit,
    markStoppedAwaitingApproval,
    completeTool,
    appendToolOutput,
    appendBackgroundOutput,
    backgroundCommandItem,
    settleBackgroundCommand,
    settleLane,
    emitNode,
    emitItem,
    emitNotice,
    emitCompaction,
    emitPlan,
    startSubagent,
    reopenSubagent,
    setSubagentModel,
    settleSubagent,
  };
}

export type CopilotProjection = ReturnType<typeof makeCopilotProjection>;
