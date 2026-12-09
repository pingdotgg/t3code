import { TurnItemId, NodeId, MessageId, ProviderThreadId, ProviderSessionId, ProviderTurnId, RunAttemptId, RunId, RuntimeRequestId } from "@t2code/contracts/baseSchemas";
import { WORKSPACE_MISSING_ERROR_CODE, type OrchestrationV2RunStatus, type OrchestrationV2RuntimeRequest } from "@t2code/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t2code/contracts/providerInstance";
import { ThreadId, type OrchestrationV2ExecutionNode } from "@t2code/contracts";
import * as DateTime from "effect/DateTime";
import { usageLimitBlockedRun, usageLimitNoticeResetAt } from "@t2code/shared/orchestrationV2ThreadError";
import { createModelCapabilities, createModelSelection } from "@t2code/shared/model";

import { describe, expect, it } from "vite-plus/test";
import { v2Projection } from "./orchestrationV2TestFixtures.ts";
import { canResumeThread, deriveLatestThreadRun, deriveResumableRunId, deriveThreadActivityRun, deriveThreadRuntime, formatSelectedEffort, isBackgroundWorkStopPending, presentRunStop, threadRuntimeHasInterruptibleRun, deriveThreadPendingBackgroundTasks, deriveReportedModelSelection, deriveProviderSubagentStatus, deriveRunlessWorkStartedAt, formatModelSelectionEffort, formatSubagentEffort, readSelectedEffortValue } from "./threadExecution.ts";

const now = DateTime.makeUnsafe("2026-07-28T10:00:00.000Z");

function request(
  id: string,
  status: OrchestrationV2RuntimeRequest["status"],
): OrchestrationV2RuntimeRequest {
  return {
    id: RuntimeRequestId.make(id),
    nodeId: NodeId.make(`node-${id}`),
    providerTurnId: null,
    nativeRequestRef: null,
    kind: "command",
    status,
    responseCapability: { type: "not_resumable", reason: "Session ended." },
    createdAt: now,
    resolvedAt: status === "pending" ? null : now,
  };
}

function run(id: string, ordinal: number, status: OrchestrationV2RunStatus) {
  return {
    id: RunId.make(id),
    threadId: v2Projection.thread.id,
    ordinal,
    providerInstanceId: v2Projection.thread.providerInstanceId,
    modelSelection: v2Projection.thread.modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make(`message-${id}`),
    rootNodeId: null,
    activeAttemptId: null,
    status,
    requestedAt: now,
    startedAt: status === "queued" ? null : now,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
}

describe("thread execution presentation", () => {
  it("derives the current root failure without inheriting errors from children or previous runs", () => {
    const failed = { ...run("limited", 1, "failed"), rootNodeId: NodeId.make("root") };
    const item = {
      id: TurnItemId.make("limit-error"),
      threadId: v2Projection.thread.id,
      runId: failed.id,
      nodeId: failed.rootNodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      type: "error" as const,
      status: "failed" as const,
      title: "Usage limit reached",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      failure: {
        class: "usage_limit" as const,
        message: "Plan limit reached",
        code: "usageLimitExceeded",
        retryable: null,
      },
    };
    const projection = { ...v2Projection, runs: [failed], turnItems: [item] };
    expect(deriveThreadRuntime(projection)).toMatchObject({
      lastError: "Plan limit reached",
      lastErrorClass: "usage_limit",
      lastErrorSource: "limit-error@2026-07-28T10:00:00.000Z",
    });
    // A retried run fails again through the same item, so only its failure time tells it apart.
    const later = DateTime.makeUnsafe("2026-07-28T10:05:00.000Z");
    const source = (input: Partial<Parameters<typeof deriveThreadRuntime>[0]>) =>
      deriveThreadRuntime({ ...projection, ...input })?.lastErrorSource;
    expect(source({ turnItems: [{ ...item, completedAt: later, updatedAt: later }] })).toBe(
      "limit-error@2026-07-28T10:05:00.000Z",
    );
    expect(source({ turnItems: [{ ...item, updatedAt: later }] })).toBe(
      "limit-error@2026-07-28T10:00:00.000Z",
    );
    const session = (lastError: string) => ({
      id: ProviderSessionId.make("failed-session"),
      driver: ProviderDriverKind.make("pi"),
      providerInstanceId: v2Projection.thread.providerInstanceId,
      status: "error" as const,
      cwd: "/repo",
      model: null,
      capabilities: {} as never,
      createdAt: now,
      updatedAt: later,
      lastError,
    });
    // A session that repeats the failure keeps its source, whatever the session's own updates.
    expect(source({ providerSessions: [session("Plan limit reached")] })).toBe(
      "limit-error@2026-07-28T10:00:00.000Z",
    );
    // Otherwise a session error belongs to the latest ended run, kept while a newer run starts.
    const ended = { ...failed, completedAt: now };
    const starting = [ended, run("next", 2, "starting")];
    expect(source({ runs: [ended], providerSessions: [session("Session failed")] })).toBe(
      "limited@2026-07-28T10:00:00.000Z",
    );
    expect(source({ runs: starting, providerSessions: [session("Session failed")] })).toBe(
      "limited@2026-07-28T10:00:00.000Z",
    );
    expect(source({ runs: starting, providerSessions: [session("Plan limit reached")] })).toBe(
      "limit-error@2026-07-28T10:00:00.000Z",
    );
    expect(deriveResumableRunId(projection, deriveThreadRuntime(projection))).toBe(failed.id);
    expect(
      deriveThreadRuntime({
        ...projection,
        turnItems: [{ ...item, nodeId: NodeId.make("child") }],
      }),
    ).toMatchObject({ lastError: null, lastErrorClass: null });
    expect(
      deriveThreadRuntime({
        ...projection,
        runs: [{ ...failed, rootNodeId: NodeId.make("new-root") }],
      }),
    ).toMatchObject({ lastError: null, lastErrorClass: null });
    expect(
      deriveThreadRuntime({ ...projection, runs: [failed, run("new", 2, "running")] }),
    ).toMatchObject({ status: "running", lastError: null, lastErrorClass: null });
  });

  it.each([
    {
      name: "a provider without native resume",
      nativeResume: false,
      delivered: true,
      resumes: false,
    },
    { name: "an undelivered message", nativeResume: false, delivered: false, resumes: true },
    { name: "a provider with native resume", nativeResume: true, delivered: true, resumes: true },
    {
      name: "a session from an older server",
      nativeResume: undefined,
      delivered: true,
      resumes: true,
    },
  ])("offers to resume an interrupted run on $name", ({ nativeResume, delivered, resumes }) => {
    const providerThreadId = ProviderThreadId.make("stopped-thread");
    const sessionId = ProviderSessionId.make("stopped-session");
    const attemptId = RunAttemptId.make("stopped-attempt");
    const stopped = { ...run("stopped", 1, "interrupted"), providerThreadId };
    const projection = {
      ...v2Projection,
      runs: [stopped],
      attempts: [{ id: attemptId, runId: stopped.id, attemptOrdinal: 1, reason: "initial" }],
      providerTurns: delivered ? [{ runAttemptId: attemptId }] : [],
      providerThreads: [{ id: providerThreadId, providerSessionId: sessionId }],
      providerSessions: [
        { id: sessionId, capabilities: { turns: { supportsNativeResume: nativeResume } } },
      ],
    } as unknown as typeof v2Projection;
    expect(deriveResumableRunId(projection, null)).toBe(resumes ? stopped.id : null);
  });

  it("keeps a subscription limit visible while later messages stay queued", () => {
    const failed = {
      ...run("limited", 1, "failed"),
      rootNodeId: NodeId.make("root"),
      completedAt: now,
    };
    const queued = run("queued", 2, "queued");
    const item = {
      id: TurnItemId.make("limit-error"),
      threadId: v2Projection.thread.id,
      runId: failed.id,
      nodeId: failed.rootNodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      type: "error" as const,
      status: "failed" as const,
      title: "Usage limit reached",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      failure: {
        class: "usage_limit" as const,
        message: "Plan limit reached",
        code: "usageLimitExceeded",
        retryable: null,
      },
    };
    const projection = { ...v2Projection, runs: [failed, queued], turnItems: [item] };

    expect(deriveLatestThreadRun(projection)?.runId).toBe(failed.id);
    expect(deriveThreadActivityRun(projection)?.runId).toBe(failed.id);
    expect(deriveThreadRuntime(projection)).toMatchObject({
      status: "failed",
      lastError: "Plan limit reached",
      lastErrorClass: "usage_limit",
    });
    expect(deriveResumableRunId(projection, deriveThreadRuntime(projection))).toBe(failed.id);
    const cancelledQueued = {
      ...run("cancelled-queued", 3, "cancelled"),
      startedAt: null,
      completedAt: now,
    };
    expect(
      usageLimitBlockedRun([failed, queued, cancelledQueued], projection.turnItems, null)?.id,
    ).toBe(failed.id);
    expect(
      deriveThreadRuntime({ ...projection, runs: [failed, queued, cancelledQueued] }),
    ).toMatchObject({ status: "failed", lastErrorClass: "usage_limit" });
    const providerError = {
      ...projection,
      turnItems: [{ ...item, failure: { ...item.failure, class: "provider_error" as const } }],
    };
    expect(deriveThreadRuntime(providerError)).toMatchObject({
      status: "queued",
      lastErrorClass: null,
    });
    expect(deriveResumableRunId(providerError, deriveThreadRuntime(providerError))).toBeNull();
    const workspaceMissing = {
      ...projection,
      turnItems: [
        {
          ...item,
          failure: {
            ...item.failure,
            class: "provider_error" as const,
            code: WORKSPACE_MISSING_ERROR_CODE,
          },
        },
      ],
    };
    expect(deriveResumableRunId(workspaceMissing, deriveThreadRuntime(workspaceMissing))).toBe(
      failed.id,
    );
  });

  it("keeps live activity attached to an executing run when a newer run is queued", () => {
    const runningRun = run("run-running", 1, "running");
    const queuedRun = run("run-queued", 2, "queued");
    const projection = { ...v2Projection, runs: [queuedRun, runningRun], updatedAt: now };

    expect(deriveLatestThreadRun(projection)?.runId).toBe(queuedRun.id);
    expect(deriveThreadActivityRun(projection)).toMatchObject({
      runId: runningRun.id,
      status: "running",
    });

    const runtime = deriveThreadRuntime(projection);
    expect(runtime).toMatchObject({
      status: "running",
      activeRunId: runningRun.id,
    });
    expect(threadRuntimeHasInterruptibleRun(runtime)).toBe(true);
  });

  it("marks an open run whose provider turn already ended", () => {
    const attemptId = RunAttemptId.make("attempt-open");
    const openRun = { ...run("run-open", 1, "running"), activeAttemptId: attemptId };
    const providerTurn = (status: "running" | "failed") => ({
      id: ProviderTurnId.make("provider-turn-open"),
      providerThreadId: ProviderThreadId.make("provider-thread-open"),
      nodeId: NodeId.make("node-open"),
      runAttemptId: attemptId,
      nativeTurnRef: null,
      ordinal: 1,
      status,
      startedAt: now,
      completedAt: status === "running" ? null : now,
    });
    const projection = (status: "running" | "failed") => ({
      ...v2Projection,
      runs: [openRun],
      providerTurns: [providerTurn(status)],
      updatedAt: now,
    });

    expect(deriveThreadActivityRun(projection("running"))?.turnEnded).toBeUndefined();
    expect(deriveThreadActivityRun(projection("failed"))).toMatchObject({
      status: "running",
      turnEnded: true,
    });
  });

  it("presents a held queue as the stopped run instead of queued work", () => {
    const interrupted = { ...run("run-interrupted", 1, "interrupted"), completedAt: now };
    const held = { ...run("run-held", 2, "queued"), queueHeld: true };
    const projection = { ...v2Projection, runs: [interrupted, held], updatedAt: now };

    expect(deriveLatestThreadRun(projection)?.runId).toBe(interrupted.id);
    expect(deriveThreadActivityRun(projection)?.runId).toBe(interrupted.id);
    expect(deriveThreadRuntime(projection)).toMatchObject({
      status: "interrupted",
      activeRunId: null,
    });
    expect(deriveResumableRunId(projection, deriveThreadRuntime(projection))).toBe(interrupted.id);

    const resumed = { ...projection, runs: [interrupted, { ...held, queueHeld: false }] };
    expect(deriveThreadRuntime(resumed)).toMatchObject({ status: "queued" });

    const onlyHeld = {
      ...projection,
      runs: [held],
      thread: { ...projection.thread, activeProviderThreadId: null },
    };
    expect(deriveLatestThreadRun(onlyHeld)).toBeNull();
    expect(deriveThreadRuntime(onlyHeld)).toBeNull();
  });

  it.each([
    { name: "no requests", requests: [], runId: "run-stopped", held: false, expected: true },
    {
      name: "a pending request",
      requests: [request("approval", "pending")],
      runId: "run-stopped",
      held: false,
      expected: false,
    },
    {
      name: "only a resolved request",
      requests: [request("approval", "resolved")],
      runId: "run-stopped",
      held: false,
      expected: true,
    },
    {
      name: "a held queue with no run to continue",
      requests: [request("approval", "pending")],
      runId: null,
      held: true,
      expected: true,
    },
  ])("decides whether Resume can start with $name", ({ requests, runId, held, expected }) => {
    expect(
      canResumeThread(
        { runtimeRequests: requests },
        runId === null ? null : RunId.make(runId),
        held,
      ),
    ).toBe(expected);
  });

  it("does not expose a queued-only run as interruptible", () => {
    const queuedRun = run("run-queued", 1, "queued");
    const projection = { ...v2Projection, runs: [queuedRun], updatedAt: now };

    expect(deriveThreadActivityRun(projection)).toMatchObject({
      runId: queuedRun.id,
      status: "queued",
    });

    const runtime = deriveThreadRuntime(projection);
    expect(runtime).toMatchObject({
      status: "queued",
      activeRunId: null,
    });
    expect(threadRuntimeHasInterruptibleRun(runtime)).toBe(false);
  });

  it("names a starting provider by its instance display name, falling back to the driver label", () => {
    const startingRun = run("run-starting", 1, "starting");
    const projection = { ...v2Projection, runs: [startingRun], updatedAt: now };
    const instanceId = startingRun.providerInstanceId;
    const driver = ProviderDriverKind.make("acpRegistry");

    expect(
      deriveThreadActivityRun(projection, [{ instanceId, driver, displayName: "OMP" }])
        ?.providerStartingLabel,
    ).toBe("Starting OMP");
    expect(
      deriveThreadActivityRun(projection, [{ instanceId, driver, displayName: undefined }])
        ?.providerStartingLabel,
    ).toBe("Starting ACP Registry");
  });
});

describe("formatSelectedEffort", () => {
  const selection = (id: string, value: string) => ({
    instanceId: ProviderInstanceId.make("pi"),
    model: "pi-model",
    options: [{ id, value }],
  });

  it("shows the picker's label for an explicit effort and keeps unknown values", () => {
    const descriptors = [
      {
        id: "effort",
        label: "Effort",
        type: "select" as const,
        options: [{ id: "xhigh", label: "Extra High" }],
      },
    ];
    expect(formatSelectedEffort(selection("effort", "xhigh"), descriptors)).toBe("Extra High");
    expect(formatSelectedEffort(selection("effort", "legacy"), descriptors)).toBe("legacy");
    expect(formatSelectedEffort(selection("thinking", "high"))).toBe("high");
  });
});

describe("presentRunStop", () => {
  const signal = (type: "run_interrupt_request" | "run_interrupt_result", runId: RunId) => ({
    id: TurnItemId.make(`${type}:${runId}`),
    threadId: v2Projection.thread.id,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: type === "run_interrupt_result" ? ("interrupted" as const) : ("completed" as const),
    title: "Interrupt",
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type,
    message: "Stopped by user",
  });
  const running = run("run-stopping", 1, "running");
  const request = signal("run_interrupt_request", running.id);

  it.each([
    {
      name: "a Stop the agent is winding down",
      runs: [running],
      turnItems: [request],
      state: "stopping",
    },
    {
      name: "a Stop the provider never confirmed",
      runs: [running],
      turnItems: [{ ...request, unresponsiveAt: now }],
      state: "unresponsive",
    },
    {
      name: "a Stop that ended the run",
      runs: [running],
      turnItems: [request, signal("run_interrupt_result", running.id)],
      state: null,
    },
    {
      name: "a settled run's background work still stopping",
      runs: [{ ...running, status: "completed" as const, completedAt: now }],
      turnItems: [request],
      state: null,
    },
    {
      name: "a settled run whose background work ignored Stop",
      runs: [{ ...running, status: "completed" as const, completedAt: now }],
      turnItems: [{ ...request, unresponsiveAt: now }],
      state: "unresponsive",
    },
  ])("presents $name", ({ runs, turnItems, state }) => {
    expect(presentRunStop({ runs, turnItems })?.state ?? null).toBe(state);
  });
});

describe("deriveRunlessWorkStartedAt", () => {
  const later = DateTime.makeUnsafe("2026-07-28T10:05:00.000Z");
  const rootTurn = (
    status: OrchestrationV2ExecutionNode["status"],
    startedAt = now,
  ): OrchestrationV2ExecutionNode => ({
    id: NodeId.make("child-root"),
    threadId: v2Projection.thread.id,
    runId: null,
    parentNodeId: null,
    rootNodeId: NodeId.make("child-root"),
    kind: "root_turn",
    status,
    countsForRun: false,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    runtimeRequestId: null,
    checkpointScopeId: null,
    startedAt,
    completedAt: null,
  });

  const nativeChild = {
    ...v2Projection,
    thread: {
      ...v2Projection.thread,
      creationSource: "provider" as const,
      lineage: {
        parentThreadId: ThreadId.make("parent"),
        relationshipToParent: "subagent" as const,
        rootThreadId: ThreadId.make("parent"),
      },
    },
  };

  it("times a provider-native subagent from its runless root turn while it works", () => {
    const projection = {
      ...nativeChild,
      thread: {
        ...nativeChild.thread,
        activeProviderThreadId: ProviderThreadId.make("native-child"),
      },
      nodes: [rootTurn("running", later)],
    };
    expect(deriveRunlessWorkStartedAt(projection)).toBe("2026-07-28T10:05:00.000Z");
    expect(deriveThreadRuntime(projection)).toBeNull();
  });

  it("ignores root turns that belong to a run, and threads the provider does not run", () => {
    const owned = { ...rootTurn("running"), runId: RunId.make("run-1") };
    expect(deriveRunlessWorkStartedAt({ ...nativeChild, nodes: [owned] })).toBeNull();
    expect(
      deriveRunlessWorkStartedAt({ ...v2Projection, nodes: [rootTurn("running")] }),
    ).toBeNull();
  });
});

describe("deriveProviderSubagentStatus", () => {
  const root = {
    id: NodeId.make("child-root"),
    threadId: v2Projection.thread.id,
    runId: null,
    parentNodeId: null,
    rootNodeId: NodeId.make("child-root"),
    kind: "root_turn" as const,
    status: "completed" as const,
    countsForRun: false,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    runtimeRequestId: null,
    checkpointScopeId: null,
    startedAt: now,
    completedAt: now,
  };
  const child = (creationSource: "provider" | "mcp") => ({
    ...v2Projection,
    thread: {
      ...v2Projection.thread,
      creationSource,
      lineage: {
        parentThreadId: ThreadId.make("parent"),
        relationshipToParent: "subagent" as const,
        rootThreadId: ThreadId.make("parent"),
      },
    },
    nodes: [root],
  });

  it("leaves T2 delegated tasks and ordinary threads alone", () => {
    expect(deriveProviderSubagentStatus(child("mcp"))).toBeNull();
    expect(deriveProviderSubagentStatus({ ...v2Projection, nodes: [root] })).toBeNull();
  });
});

describe("provider-reported model selection", () => {
  const selected = v2Projection.thread.modelSelection;
  const reported = { ...selected, options: [{ id: "reasoningEffort", value: "default" }] };
  const providerThread = {
    id: ProviderThreadId.make("active"),
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: selected.instanceId,
    providerSessionId: ProviderSessionId.make("session"),
    appThreadId: v2Projection.thread.id,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "idle" as const,
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    nativeMetadata: { modelSelection: reported },
  };
  const projection = {
    ...v2Projection,
    thread: { ...v2Projection.thread, activeProviderThreadId: providerThread.id },
    providerThreads: [providerThread],
  };

  it("reads only the active provider thread's reported selection", () => {
    expect(deriveReportedModelSelection(projection)).toBe(reported);
    expect(
      deriveReportedModelSelection({
        ...projection,
        thread: { ...projection.thread, activeProviderThreadId: null },
      }),
    ).toBeNull();
    expect(
      deriveReportedModelSelection({
        ...projection,
        providerThreads: [
          { ...providerThread, providerInstanceId: ProviderInstanceId.make("other") },
        ],
      }),
    ).toBeNull();
  });
});

describe("formatModelSelectionEffort", () => {
  it("labels an old Ultracode effort by the effort it runs at", () => {
    const models = [
      {
        slug: "claude-opus-5-5",
        name: "Claude Opus 5.5",
        isCustom: false,
        capabilities: createModelCapabilities({
          optionDescriptors: [
            {
              id: "effort",
              label: "Reasoning",
              type: "select",
              options: [
                { id: "high", label: "High", isDefault: true },
                { id: "xhigh", label: "Extra High" },
              ],
            },
            { id: "ultracode", label: "Ultracode", type: "boolean" },
          ],
        }),
      },
    ];
    const selection = createModelSelection(
      ProviderInstanceId.make("claudeAgent"),
      "claude-opus-5-5",
      [{ id: "effort", value: "ultracode" }],
    );

    expect(formatModelSelectionEffort(selection, models)).toBe("Extra High");
  });

  it("reads ACP thought_level and role: reasoning controls for cataloged and uncataloged models", () => {
    const models = [
      {
        slug: "gemini-4-neon",
        name: "Gemini 4 Neon",
        isCustom: false,
        capabilities: createModelCapabilities({
          optionDescriptors: [
            {
              id: "thought_level",
              label: "Thinking",
              type: "select",
              role: "reasoning",
              options: [
                { id: "medium", label: "Medium", isDefault: true },
                { id: "high", label: "High" },
              ],
            },
          ],
        }),
      },
      {
        slug: "acp-custom-agent",
        name: "ACP Custom Agent",
        isCustom: false,
        capabilities: createModelCapabilities({
          optionDescriptors: [
            {
              id: "custom_thinking_mode",
              label: "Thinking",
              type: "select",
              role: "reasoning",
              options: [{ id: "deep", label: "Deep" }],
            },
          ],
        }),
      },
    ];
    const antigravitySelection = createModelSelection(
      ProviderInstanceId.make("antigravity"),
      "gemini-4-neon",
      [{ id: "thought_level", value: "high" }],
    );
    const customSelection = createModelSelection(
      ProviderInstanceId.make("acpRegistry"),
      "acp-custom-agent",
      [{ id: "custom_thinking_mode", value: "deep" }],
    );
    const uncatalogedSelection = createModelSelection(
      ProviderInstanceId.make("antigravity"),
      "gemini-4-neon-preview",
      [{ id: "thought_level", value: "high" }],
    );

    expect(formatModelSelectionEffort(antigravitySelection, models)).toBe("High");
    expect(formatModelSelectionEffort(customSelection, models)).toBe("Deep");
    expect(
      formatSubagentEffort({
        modelSlug: "gemini-4-neon-preview",
        modelSelection: uncatalogedSelection,
        provider: { driver: ProviderDriverKind.make("antigravity"), models },
      }),
    ).toBe("high");
    expect(
      readSelectedEffortValue(customSelection, models[1]?.capabilities?.optionDescriptors),
    ).toBe("deep");
  });
});

describe("isBackgroundWorkStopPending", () => {
  const sent = { threadKey: "env:thread", taskIds: ["dev-server"], retryAt: null };
  const accepted = { ...sent, retryAt: 10_000 };

  it("ends once the stopped tasks leave, even if new work starts", () => {
    expect(isBackgroundWorkStopPending(accepted, "env:thread", [], false)).toBe(false);
    expect(isBackgroundWorkStopPending(accepted, "env:thread", [{ taskId: "next" }], false)).toBe(
      false,
    );
  });
});

describe("deriveThreadPendingBackgroundTasks", () => {
  const providerInstanceId = v2Projection.thread.providerInstanceId;
  const runOf = (ordinal: number, status: string) => ({
    id: RunId.make(`run-${ordinal}`),
    ordinal,
    status,
  });
  const itemOf = (ordinal: number, type: string, nativeId: string, input: string) => ({
    id: TurnItemId.make(`item-${nativeId}`),
    type,
    status: "running",
    title: null,
    runId: RunId.make(`run-${ordinal}`),
    nativeItemRef: { nativeId },
    input,
  });
  const projection = (overrides: object) =>
    ({ ...v2Projection, ...overrides }) as unknown as typeof v2Projection;

  it("uses the shell's full roster when older subagent rows are outside loaded history", () => {
    const pendingBackgroundTasks = [
      { taskId: "older-child-1", kind: "subagent" },
      { taskId: "older-child-2", kind: "subagent" },
      { taskId: "recent-child", kind: "subagent" },
      { taskId: "shell-1", kind: "command", awaited: true },
    ] as const;
    const detail = projection({
      runs: [runOf(3, "completed")],
      turnItems: [itemOf(3, "subagent", "recent-child", "")],
    });

    expect(
      deriveThreadPendingBackgroundTasks(detail, { pendingBackgroundTasks, runtime: null }),
    ).toEqual(pendingBackgroundTasks);
    expect(
      deriveThreadPendingBackgroundTasks(detail, { pendingBackgroundTasks: [], runtime: null }),
    ).toEqual([]);
  });

  it.each(["queued", "preparing", "running"] as const)(
    "keeps an earlier run's background shell while a %s follow-up run has a foreground command",
    (followUpStatus) => {
      expect(
        deriveThreadPendingBackgroundTasks(
          projection({
            runs: [runOf(1, "completed"), runOf(2, followUpStatus)],
            turnItems: [
              itemOf(1, "command_execution", "shell-1", "sleep 600"),
              itemOf(2, "command_execution", "shell-2", "sleep 15"),
            ],
          }),
          {
            pendingBackgroundTasks: [],
            runtime: {
              status: followUpStatus,
              activeRunId: followUpStatus === "queued" ? null : RunId.make("run-2"),
              providerInstanceId,
              providerName: null,
              lastError: null,
              updatedAt: DateTime.formatIso(now),
            },
          },
        ),
      ).toEqual([{ taskId: "shell-1", runId: "run-1", description: "sleep 600", kind: "command" }]);
    },
  );

  it("does not list a live run's child from the provider roster as background", () => {
    // The roster is not run-tied; Muse keys it by the child session id its rows carry.
    expect(
      deriveThreadPendingBackgroundTasks(
        projection({
          runs: [runOf(1, "completed"), runOf(2, "running")],
          providerThreads: [
            {
              id: "provider-thread-1",
              providerInstanceId,
              pendingBackgroundTasks: [
                { taskId: "child-session-1", kind: "subagent" },
                { taskId: "child-session-2", kind: "subagent" },
              ],
            },
          ],
          turnItems: [
            { ...itemOf(1, "subagent", "child-session-1", ""), prompt: "child 1" },
            { ...itemOf(2, "subagent", "child-session-2", ""), prompt: "child 2" },
          ],
        }),
      ),
    ).toEqual([{ taskId: "child-session-1", kind: "subagent", providerInstanceId }]);
  });

  it("keeps an earlier run's roster-only monitor while a follow-up run executes", () => {
    // Claude completes the Monitor launch row on success; only the roster tracks the task.
    expect(
      deriveThreadPendingBackgroundTasks(
        projection({
          runs: [runOf(1, "completed"), runOf(2, "running")],
          providerThreads: [
            {
              id: "provider-thread-1",
              providerInstanceId,
              pendingBackgroundTasks: [{ taskId: "b1htjkjev", kind: "monitor" }],
            },
          ],
          turnItems: [
            { ...itemOf(1, "dynamic_tool", "toolu-monitor", ""), status: "completed" },
            itemOf(2, "command_execution", "shell-2", "sleep 15"),
          ],
        }),
      ),
    ).toEqual([{ taskId: "b1htjkjev", kind: "monitor" }]);
  });

  it("keeps the provider roster while a follow-up run only waits in the queue", () => {
    expect(
      deriveThreadPendingBackgroundTasks(
        projection({
          runs: [runOf(1, "waiting"), runOf(2, "queued")],
          providerThreads: [
            {
              id: "provider-thread-1",
              providerInstanceId,
              pendingBackgroundTasks: [{ taskId: "task-1", kind: "background_task" }],
            },
          ],
        }),
      ),
    ).toEqual([{ taskId: "task-1", kind: "background_task" }]);
  });
});

describe("usageLimitNoticeResetAt", () => {
  const runId = RunId.make("limited-run");
  const stoppedAt = "2026-07-28T10:00:00.000Z";
  const retryAt = "2026-07-28T10:02:00.000Z";
  const expired = "2026-07-28T09:00:00.000Z";
  const later = "2026-07-28T11:00:00.000Z";
  const recovery = { runId, resetAt: retryAt, autoResume: true, snooze: false };
  const cancelled = { ...recovery, autoResume: false };
  const snoozed = { ...cancelled, snooze: true };
  const otherRun = { ...recovery, runId: RunId.make("earlier-run") };
  it.each([
    ["the provider's later reset", later, recovery, null, stoppedAt, later],
    [
      "a retry armed for the run when the provider gave no reset",
      null,
      recovery,
      null,
      stoppedAt,
      retryAt,
    ],
    [
      "a retry armed for the run over an expired reset",
      expired,
      recovery,
      null,
      stoppedAt,
      retryAt,
    ],
    ["a retry the recovery's pending snooze holds", null, snoozed, retryAt, stoppedAt, retryAt],
    [
      "the expired reset when the recovery is for another run",
      expired,
      otherRun,
      null,
      stoppedAt,
      expired,
    ],
    [
      "nothing when the recovery's own reset has expired",
      null,
      { ...recovery, resetAt: expired },
      null,
      stoppedAt,
      null,
    ],
    [
      "the expired reset after auto-resume is cancelled",
      expired,
      cancelled,
      null,
      stoppedAt,
      expired,
    ],
    [
      "nothing after Stop holds the retry without auto-resume",
      null,
      cancelled,
      null,
      stoppedAt,
      null,
    ],
    ["nothing once the recovery's snooze has passed", null, snoozed, retryAt, retryAt, null],
  ] as const)("offers %s", (_label, resetAt, limitRecovery, snoozedUntil, now, expected) => {
    expect(
      usageLimitNoticeResetAt({
        runId,
        resetAt,
        stoppedAtMs: Date.parse(stoppedAt),
        recovery: limitRecovery,
        snoozedUntilMs: snoozedUntil === null ? null : Date.parse(snoozedUntil),
        nowMs: Date.parse(now),
      }),
    ).toBe(expected);
  });
});
