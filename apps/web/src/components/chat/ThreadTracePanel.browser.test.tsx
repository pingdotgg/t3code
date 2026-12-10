import "~/index.css";
import {
  EnvironmentId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ThreadTrace,
  type OrchestrationV2TraceItem,
  type OrchestrationV2TraceThread,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const BASE_MS = Date.parse("2026-12-09T10:00:00.000Z");
const dt = (offsetMs: number) => DateTime.makeUnsafe(BASE_MS + offsetMs);

const mockState = vi.hoisted(() => ({
  traceData: null as OrchestrationV2ThreadTrace | null,
  isPending: false,
  error: null as string | null,
  refreshCalls: 0,
  liveProjection: null as Record<string, unknown> | null,
  openedThreads: [] as string[],
}));

vi.mock(
  import("~/state/orchestration"),
  () =>
    ({
      orchestrationEnvironment: {
        threadTrace: () => null,
      },
    }) as never,
);

vi.mock(
  import("~/state/entities"),
  () =>
    ({
      useServerConfigs: () =>
        new Map([[EnvironmentId.make("env-1"), { environmentId: EnvironmentId.make("env-1") }]]),
      useQuietThreadProjection: () =>
        mockState.liveProjection === null ? null : { projection: mockState.liveProjection },
    }) as never,
);

vi.mock(
  import("~/state/query"),
  () =>
    ({
      useEnvironmentQuery: () => ({
        data: mockState.traceData,
        dataUpdatedAt: BASE_MS,
        error: mockState.error,
        failure: null,
        isPending: mockState.isPending,
        isSuccess: mockState.traceData !== null,
        refresh: () => {
          mockState.refreshCalls += 1;
        },
      }),
    }) as never,
);

vi.mock(
  import("~/rightPanelStore"),
  () =>
    ({
      useRightPanelStore: {
        getState: () => ({
          openThread: (_parent: unknown, childThreadId: string) => {
            mockState.openedThreads.push(childThreadId);
          },
          open: vi.fn(),
          openFile: vi.fn(),
        }),
      },
    }) as never,
);

import { render } from "../../../test/render";
import { ThreadTracePanel } from "./ThreadTracePanel";

const THREAD_REF: ScopedThreadRef = {
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make("thread-root"),
};

function makeItem(
  ordinal: number,
  overrides: Partial<OrchestrationV2TraceItem> & {
    readonly startOffsetMs: number;
    readonly endOffsetMs: number;
  },
): OrchestrationV2TraceItem {
  const { startOffsetMs, endOffsetMs, ...rest } = overrides;
  return {
    id: TurnItemId.make(`item-${ordinal}`),
    threadId: ThreadId.make("thread-root"),
    runId: RunId.make("run-1"),
    nodeId: NodeId.make("node-root"),
    providerTurnId: ProviderTurnId.make("turn-1"),
    ordinal,
    type: "dynamic_tool",
    action: "read",
    status: "completed",
    startedAt: dt(startOffsetMs),
    completedAt: dt(endOffsetMs),
    updatedAt: dt(endOffsetMs),
    title: `Item ${ordinal}`,
    ...rest,
  };
}

function makeThread(
  overrides: Partial<OrchestrationV2TraceThread> & { readonly threadId: ThreadId },
): OrchestrationV2TraceThread {
  return {
    parentThreadId: null,
    parentSubagentId: null,
    depth: 0,
    title: "Main agent",
    model: "claude-opus-4-6",
    driver: ProviderDriverKind.make("claudeAgent"),
    providerInstanceId: ProviderInstanceId.make("claude"),
    createdAt: dt(0),
    updatedAt: dt(40_000),
    runs: [],
    nodes: [],
    subagents: [],
    providerTurns: [],
    runtimeRequests: [],
    items: [],
    itemsTruncated: false,
    totalItemCount: 0,
    ...overrides,
  };
}

function buildRichTrace(): OrchestrationV2ThreadTrace {
  const root = makeThread({
    threadId: ThreadId.make("thread-root"),
    title: "Refactor Trace Panel",
    runs: [
      {
        id: RunId.make("run-1"),
        threadId: ThreadId.make("thread-root"),
        ordinal: 1,
        status: "completed",
        startedAt: dt(0),
        completedAt: dt(40_000),
        createdAt: dt(0),
      },
    ],
    providerTurns: [
      {
        id: ProviderTurnId.make("turn-1"),
        threadId: ThreadId.make("thread-root"),
        nodeId: NodeId.make("node-root"),
        runAttemptId: RunAttemptId.make("att-1"),
        ordinal: 1,
        status: "completed",
        startedAt: dt(0),
        completedAt: dt(40_000),
        tokenUsage: { usedTokens: 48_000, maxTokens: 200_000, updatedAt: "2026-12-09T10:00:40Z" },
        turnTokenUsage: {
          usageScope: "main_agent",
          usageStatus: "complete",
          inputTokens: 42_000,
          outputTokens: 3_200,
          hasSubagents: true,
        },
      },
    ],
    nodes: [
      {
        id: NodeId.make("node-root"),
        threadId: ThreadId.make("thread-root"),
        runId: RunId.make("run-1"),
        parentNodeId: null,
        rootNodeId: NodeId.make("node-root"),
        kind: "root_turn",
        status: "completed",
        startedAt: dt(0),
        completedAt: dt(40_000),
      },
      {
        id: NodeId.make("sub-impl"),
        threadId: ThreadId.make("thread-root"),
        runId: RunId.make("run-1"),
        parentNodeId: NodeId.make("node-root"),
        rootNodeId: NodeId.make("node-root"),
        kind: "subagent",
        status: "completed",
        startedAt: dt(4_000),
        completedAt: dt(28_000),
      },
      {
        id: NodeId.make("sub-verify"),
        threadId: ThreadId.make("thread-root"),
        runId: RunId.make("run-1"),
        parentNodeId: NodeId.make("sub-impl"),
        rootNodeId: NodeId.make("node-root"),
        kind: "subagent",
        status: "failed",
        startedAt: dt(16_000),
        completedAt: dt(26_000),
      },
    ],
    subagents: [
      {
        id: NodeId.make("sub-impl"),
        threadId: ThreadId.make("thread-root"),
        runId: RunId.make("run-1"),
        parentNodeId: NodeId.make("node-root"),
        origin: "provider_native",
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: ProviderInstanceId.make("claude"),
        childThreadId: ThreadId.make("thread-impl"),
        title: "Implement DAG Layout",
        model: "claude-sonnet-4-6",
        status: "completed",
        progress: "Updated TraceDagView.tsx",
        startedAt: dt(4_000),
        completedAt: dt(28_000),
        updatedAt: dt(28_000),
      },
      {
        id: NodeId.make("sub-verify"),
        threadId: ThreadId.make("thread-root"),
        runId: RunId.make("run-1"),
        parentNodeId: NodeId.make("sub-impl"),
        origin: "provider_native",
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: ProviderInstanceId.make("claude"),
        childThreadId: ThreadId.make("thread-verify"),
        title: "Verify Tests",
        model: "claude-haiku-4-5",
        status: "failed",
        startedAt: dt(16_000),
        completedAt: dt(26_000),
        updatedAt: dt(26_000),
      },
      {
        id: NodeId.make("sub-review"),
        threadId: ThreadId.make("thread-root"),
        runId: RunId.make("run-1"),
        parentNodeId: NodeId.make("node-root"),
        origin: "provider_native",
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: ProviderInstanceId.make("claude"),
        childThreadId: ThreadId.make("thread-review"),
        title: "Architecture Critique",
        model: "claude-opus-4-6",
        status: "completed",
        startedAt: dt(29_000),
        completedAt: dt(36_000),
        updatedAt: dt(36_000),
      },
    ],
    items: [
      makeItem(1, {
        action: "read",
        title: "Read ThreadTracePanel.tsx",
        filePaths: ["/repo/apps/web/src/components/chat/ThreadTracePanel.tsx"],
        startOffsetMs: 500,
        endOffsetMs: 2_000,
      }),
    ],
  });

  const implThread = makeThread({
    threadId: ThreadId.make("thread-impl"),
    parentThreadId: ThreadId.make("thread-root"),
    parentSubagentId: NodeId.make("sub-impl"),
    depth: 1,
    title: "Implement DAG Layout",
    items: [
      makeItem(1, {
        id: TurnItemId.make("impl-edit-1"),
        threadId: ThreadId.make("thread-impl"),
        type: "file_change",
        action: "edit",
        title: "Edit TraceDagView.tsx",
        filePaths: ["/repo/apps/web/src/components/chat/trace/TraceDagView.tsx"],
        additions: 140,
        deletions: 12,
        startOffsetMs: 6_000,
        endOffsetMs: 14_000,
      }),
    ],
  });

  const verifyThread = makeThread({
    threadId: ThreadId.make("thread-verify"),
    parentThreadId: ThreadId.make("thread-root"),
    parentSubagentId: NodeId.make("sub-verify"),
    depth: 1,
    title: "Verify Tests",
    items: [
      makeItem(1, {
        id: TurnItemId.make("verify-read-1"),
        threadId: ThreadId.make("thread-verify"),
        action: "read",
        title: "Read TraceDagView.tsx",
        filePaths: ["/repo/apps/web/src/components/chat/trace/TraceDagView.tsx"],
        startOffsetMs: 17_000,
        endOffsetMs: 18_500,
      }),
      makeItem(2, {
        id: TurnItemId.make("verify-cmd-1"),
        threadId: ThreadId.make("thread-verify"),
        type: "command_execution",
        action: "command",
        title: "pnpm test trace",
        commandProgram: "pnpm",
        exitCode: 1,
        status: "failed",
        startOffsetMs: 19_000,
        endOffsetMs: 25_000,
      }),
    ],
  });

  const reviewThread = makeThread({
    threadId: ThreadId.make("thread-review"),
    parentThreadId: ThreadId.make("thread-root"),
    parentSubagentId: NodeId.make("sub-review"),
    depth: 1,
    title: "Architecture Critique",
    items: [
      makeItem(1, {
        id: TurnItemId.make("review-think"),
        threadId: ThreadId.make("thread-review"),
        type: "reasoning",
        action: "reasoning",
        title: "Comparing layered layout tradeoffs",
        startOffsetMs: 30_000,
        endOffsetMs: 33_000,
      }),
      makeItem(2, {
        id: TurnItemId.make("review-reply"),
        threadId: ThreadId.make("thread-review"),
        type: "assistant_message",
        action: "assistant",
        title: "Assistant response",
        startOffsetMs: 33_000,
        endOffsetMs: 35_500,
      }),
    ],
  });

  return {
    rootThreadId: ThreadId.make("thread-root"),
    generatedAt: dt(40_000),
    maxDepth: 3,
    threads: [root, implThread, verifyThread, reviewThread],
    truncated: false,
  };
}

function resetMockState() {
  mockState.traceData = buildRichTrace();
  mockState.isPending = false;
  mockState.error = null;
  mockState.refreshCalls = 0;
  mockState.liveProjection = null;
  mockState.openedThreads = [];
}

describe("ThreadTracePanel", () => {
  it("inspects subagent work inline in Timeline and exposes pure-reply subagent steps", async () => {
    resetMockState();
    const container = document.createElement("div");
    container.style.width = "540px";
    container.style.height = "680px";
    await using screen = await render(
      <ThreadTracePanel threadRef={THREAD_REF} workspaceRoot="/repo" visible />,
      { container },
    );

    await expect.element(screen.getByTestId("thread-trace-panel")).toBeVisible();
    // Clicking a subagent row opens the inline inspector without navigating away.
    await screen.getByRole("button", { name: /^Implement DAG Layout/ }).click();
    const inspector = screen.getByTestId("trace-agent-inspector");
    await expect.element(inspector).toBeVisible();
    await expect.element(inspector.getByText("Edit TraceDagView.tsx")).toBeVisible();
    expect(mockState.openedThreads).toEqual([]);

    // Explicit Open thread button navigates to child thread.
    await inspector.getByRole("button", { name: "Open thread" }).click();
    expect(mockState.openedThreads).toEqual(["thread-impl"]);

    // Pure-reply subagent automatically defaults to All steps and displays its reasoning/reply!
    await screen.getByRole("button", { name: /^Architecture Critique/ }).click();
    await expect
      .element(
        screen.getByTestId("trace-agent-inspector").getByText("Comparing layered layout tradeoffs"),
      )
      .toBeVisible();
  });

  it("renders interactive DAG view with critical path, file flow, layout switch, and node inspection", async () => {
    resetMockState();
    const container = document.createElement("div");
    container.style.width = "640px";
    container.style.height = "720px";
    await using screen = await render(
      <ThreadTracePanel threadRef={THREAD_REF} workspaceRoot="/repo" visible />,
      { container },
    );

    await screen.getByRole("button", { name: /^DAG \(4\)$/ }).click();
    const dagCanvas = screen.getByTestId("trace-dag-canvas");
    await expect.element(dagCanvas).toBeVisible();

    // All 4 agent nodes are rendered with what they did visible right on the card!
    await expect.element(dagCanvas.getByText("Refactor Trace Panel")).toBeVisible();
    await expect.element(dagCanvas.getByText("Implement DAG Layout")).toBeVisible();
    await expect.element(dagCanvas.getByText("Verify Tests")).toBeVisible();
    await expect.element(dagCanvas.getByText("Architecture Critique")).toBeVisible();
    await expect.element(dagCanvas.getByText("Edit TraceDagView.tsx")).toBeVisible();
    await expect.element(dagCanvas.getByText("pnpm test trace")).toBeVisible();

    // Toggle Critical path, File flow, and Left-right layout
    await screen.getByRole("button", { name: /Critical path/ }).click();
    await screen.getByRole("button", { name: /File flow/ }).click();
    await screen.getByRole("button", { name: /Switch to left-to-right layout/ }).click();

    // Clicking a DAG node opens the shared Agent Inspector showing its tool steps
    await screen.getByRole("button", { name: "Inspect Verify Tests" }).click();
    const inspector = screen.getByTestId("trace-agent-inspector");
    await expect.element(inspector).toBeVisible();
    await expect.element(inspector.getByText("pnpm test trace")).toBeVisible();
    await expect.element(inspector.getByText("Read TraceDagView.tsx")).toBeVisible();
  });

  it("auto-refreshes trace when liveProjection includes a subagent child thread missing from cached trace", async () => {
    resetMockState();
    const rootOnlyTrace: OrchestrationV2ThreadTrace = {
      rootThreadId: ThreadId.make("thread-root"),
      generatedAt: dt(1_000),
      maxDepth: 3,
      threads: [makeThread({ threadId: ThreadId.make("thread-root") })],
      truncated: false,
    };
    mockState.traceData = rootOnlyTrace;
    mockState.liveProjection = {
      thread: {
        id: ThreadId.make("thread-root"),
        projectId: ProjectId.make("proj-1"),
        title: "Main agent",
        providerInstanceId: ProviderInstanceId.make("claude"),
        modelSelection: { instanceId: ProviderInstanceId.make("claude"), model: "claude-opus-4-6" },
        activeProviderThreadId: null,
        createdAt: dt(0),
        updatedAt: dt(5_000),
      },
      runs: [],
      nodes: [],
      subagents: [
        {
          id: NodeId.make("sub-live"),
          threadId: ThreadId.make("thread-root"),
          runId: RunId.make("run-1"),
          parentNodeId: NodeId.make("node-root"),
          origin: "provider_native",
          createdBy: "agent",
          driver: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: ProviderInstanceId.make("claude"),
          providerThreadId: null,
          childThreadId: ThreadId.make("thread-missing-child"),
          nativeTaskRef: null,
          prompt: "Inspect files",
          title: "Live Scout",
          model: "claude-haiku-4-5",
          status: "running",
          progress: "Scanning components",
          result: null,
          startedAt: dt(2_000),
          completedAt: null,
          updatedAt: dt(5_000),
        },
      ],
      providerThreads: [],
      providerTurns: [],
      runtimeRequests: [],
      turnItems: [],
    };

    const container = document.createElement("div");
    container.style.width = "540px";
    container.style.height = "640px";
    await using screen = await render(
      <ThreadTracePanel threadRef={THREAD_REF} workspaceRoot="/repo" visible />,
      { container },
    );

    await expect.element(screen.getByText("Live Scout")).toBeVisible();
    // Once trace fetch is settled (not pending), subagents must NOT remain stuck on "syncing…".
    await expect.element(page.getByText("syncing…")).not.toBeInTheDocument();
    expect(mockState.refreshCalls).toBeGreaterThanOrEqual(1);

    // While trace fetch IS actively pending, missing child threads show "syncing…".
    mockState.isPending = true;
    await screen.rerender(
      <ThreadTracePanel threadRef={THREAD_REF} workspaceRoot="/repo" visible />,
    );
    await expect.element(page.getByText("syncing…")).toBeVisible();
  });

  it("navigates from Tools view action row to filtered Timeline", async () => {
    resetMockState();
    const container = document.createElement("div");
    container.style.width = "540px";
    container.style.height = "640px";
    await using screen = await render(
      <ThreadTracePanel threadRef={THREAD_REF} workspaceRoot="/repo" visible />,
      { container },
    );

    await screen.getByRole("button", { name: "Tools", exact: true }).click();
    await expect.element(screen.getByText("Calls by kind")).toBeVisible();
    await screen.getByRole("button", { name: /Command/ }).click();

    // Returned to Timeline with Command filter active (Clear button visible)
    await expect.element(screen.getByRole("button", { name: "Clear" })).toBeVisible();
  });
});
