import {
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ThreadTrace,
  type OrchestrationV2TraceItem,
  type OrchestrationV2TraceThread,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  TRACE_IDLE_GAP_THRESHOLD_MS,
  aggregateThreadTrace,
  computeTraceDagLayout,
  formatCompactGap,
  isSearchNoMatchExit,
  isTraceItemFailure,
  mergeLiveProjectionIntoTrace,
  type LiveTraceProjectionSlice,
} from "./threadTrace.ts";

const BASE_MS = Date.parse("2026-12-09T10:00:00.000Z");
const dt = (offsetMs: number) => DateTime.makeUnsafe(BASE_MS + offsetMs);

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
    updatedAt: dt(60_000),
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

describe("failure nuance", () => {
  it("treats grep/rg exit code 1 as no-match instead of failure, while exit code 2 fails", () => {
    const rgNoMatch = makeItem(1, {
      type: "command_execution",
      action: "command",
      status: "failed",
      commandProgram: "rg",
      exitCode: 1,
      outputIndicatesFailure: true,
      startOffsetMs: 0,
      endOffsetMs: 120,
    });
    expect(isSearchNoMatchExit(rgNoMatch)).toBe(true);
    expect(isTraceItemFailure(rgNoMatch)).toBe(false);

    const rgError = makeItem(2, {
      type: "command_execution",
      action: "command",
      status: "failed",
      commandProgram: "rg",
      exitCode: 2,
      startOffsetMs: 200,
      endOffsetMs: 320,
    });
    expect(isSearchNoMatchExit(rgError)).toBe(false);
    expect(isTraceItemFailure(rgError)).toBe(true);

    const gitFail = makeItem(3, {
      type: "command_execution",
      action: "command",
      status: "completed",
      commandProgram: "git",
      exitCode: 1,
      startOffsetMs: 400,
      endOffsetMs: 500,
    });
    expect(isSearchNoMatchExit(gitFail)).toBe(false);
    expect(isTraceItemFailure(gitFail)).toBe(true);
  });
});

describe("aggregateThreadTrace", () => {
  it("computes mutually exclusive wall-time breakdown across model, tools, waiting, and delegated", () => {
    // 100s run: 15s wait (10..25), 20s tool (20..40 -> 15s net), 40s subagent (35..75 -> 35s net), 35s model.
    const rootThread = makeThread({
      threadId: ThreadId.make("thread-root"),
      runs: [
        {
          id: RunId.make("run-1"),
          threadId: ThreadId.make("thread-root"),
          ordinal: 1,
          status: "completed",
          startedAt: dt(0),
          completedAt: dt(100_000),
          createdAt: dt(0),
        },
      ],
      runtimeRequests: [
        {
          id: RuntimeRequestId.make("req-1"),
          threadId: ThreadId.make("thread-root"),
          nodeId: NodeId.make("node-root"),
          providerTurnId: ProviderTurnId.make("turn-1"),
          kind: "command",
          status: "resolved",
          createdAt: dt(10_000),
          resolvedAt: dt(25_000),
        },
      ],
      subagents: [
        {
          id: NodeId.make("sub-1"),
          threadId: ThreadId.make("thread-root"),
          runId: RunId.make("run-1"),
          parentNodeId: NodeId.make("node-root"),
          origin: "app_owned",
          driver: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: ProviderInstanceId.make("claude"),
          childThreadId: ThreadId.make("thread-child"),
          title: "Explore",
          model: "claude-haiku-4-5",
          status: "completed",
          startedAt: dt(35_000),
          completedAt: dt(75_000),
          updatedAt: dt(75_000),
        },
      ],
      items: [
        makeItem(1, {
          type: "command_execution",
          action: "command",
          commandProgram: "vitest",
          exitCode: 0,
          startOffsetMs: 20_000,
          endOffsetMs: 40_000,
        }),
      ],
    });
    const childThread = makeThread({
      threadId: ThreadId.make("thread-child"),
      parentThreadId: ThreadId.make("thread-root"),
      parentSubagentId: NodeId.make("sub-1"),
      depth: 1,
      title: "Explore",
      items: [
        makeItem(1, {
          threadId: ThreadId.make("thread-child"),
          action: "read",
          filePaths: ["/repo/src/index.ts"],
          startOffsetMs: 36_000,
          endOffsetMs: 36_500,
        }),
      ],
    });
    const trace: OrchestrationV2ThreadTrace = {
      rootThreadId: ThreadId.make("thread-root"),
      generatedAt: dt(100_000),
      maxDepth: 3,
      threads: [rootThread, childThread],
      truncated: false,
    };

    const summary = aggregateThreadTrace(trace, {
      nowMs: BASE_MS + 100_000,
      workspaceRoot: "/repo",
    });

    expect(summary.timeBreakdown.activeWallMs).toBe(100_000);
    expect(summary.timeBreakdown.waitingMs).toBe(15_000);
    expect(summary.timeBreakdown.toolsMs).toBe(15_000);
    expect(summary.timeBreakdown.delegatedMs).toBe(35_000);
    expect(summary.timeBreakdown.modelMs).toBe(35_000);
    expect(
      summary.timeBreakdown.waitingMs +
        summary.timeBreakdown.toolsMs +
        summary.timeBreakdown.delegatedMs +
        summary.timeBreakdown.modelMs,
    ).toBe(summary.timeBreakdown.activeWallMs);
  });

  it("folds short same-kind bursts while keeping failures unfolded, and compresses >30m idle gaps", () => {
    const gapMs = 14 * 60 * 60 * 1000; // 14 hours
    const rootThread = makeThread({
      threadId: ThreadId.make("thread-root"),
      items: [
        // Burst of 3 short reads within 1.5s
        makeItem(1, {
          action: "read",
          filePaths: ["src/a.ts"],
          startOffsetMs: 0,
          endOffsetMs: 200,
        }),
        makeItem(2, {
          action: "read",
          filePaths: ["src/b.ts"],
          startOffsetMs: 300,
          endOffsetMs: 500,
        }),
        makeItem(3, {
          action: "read",
          filePaths: ["src/a.ts"],
          startOffsetMs: 600,
          endOffsetMs: 800,
        }),
        // Immediate failure must NOT fold into the read burst
        makeItem(4, {
          action: "read",
          status: "failed",
          filePaths: ["src/missing.ts"],
          startOffsetMs: 900,
          endOffsetMs: 1_000,
        }),
        // After a 14h idle gap, a second run occurs
        makeItem(5, {
          type: "file_change",
          action: "edit",
          filePaths: ["src/a.ts"],
          additions: 12,
          deletions: 4,
          startOffsetMs: 1_000 + gapMs,
          endOffsetMs: 5_000 + gapMs,
        }),
      ],
    });
    const trace: OrchestrationV2ThreadTrace = {
      rootThreadId: ThreadId.make("thread-root"),
      generatedAt: dt(5_000 + gapMs),
      maxDepth: 3,
      threads: [rootThread],
      truncated: false,
    };

    const summary = aggregateThreadTrace(trace, {
      nowMs: BASE_MS + 5_000 + gapMs,
      foldBursts: true,
    });

    expect(summary.axis.gaps).toHaveLength(1);
    expect(summary.axis.gaps[0]!.durationMs).toBeGreaterThan(TRACE_IDLE_GAP_THRESHOLD_MS);
    expect(summary.axis.gaps[0]!.label).toBe("14h");
    expect(formatCompactGap(45 * 60 * 1000)).toBe("45m");

    const rootAgent = summary.agents[0]!;
    // 3 marks: 1 folded burst of 3 reads, 1 failed read, 1 edit after gap
    expect(rootAgent.marks).toHaveLength(3);
    expect(rootAgent.marks[0]!.count).toBe(3);
    expect(rootAgent.marks[0]!.isFailure).toBe(false);
    expect(rootAgent.marks[1]!.count).toBe(1);
    expect(rootAgent.marks[1]!.isFailure).toBe(true);
    expect(rootAgent.marks[2]!.action).toBe("edit");

    // Task entries should also contain the inline gap marker
    expect(rootAgent.taskEntries.map((entry) => entry.kind)).toEqual([
      "burst",
      "item",
      "gap",
      "item",
    ]);

    // Unfolded mode keeps every item as its own mark
    const unfolded = aggregateThreadTrace(trace, {
      nowMs: BASE_MS + 5_000 + gapMs,
      foldBursts: false,
    });
    expect(unfolded.agents[0]!.marks).toHaveLength(5);

    // File heatmap merges src/a.ts reads (2) + writes (1) = 3 touches
    expect(summary.files[0]!.path).toBe("src/a.ts");
    expect(summary.files[0]!.reads).toBe(2);
    expect(summary.files[0]!.writes).toBe(1);
    expect(summary.files[0]!.totalTouches).toBe(3);
    expect(summary.files[0]!.additions).toBe(12);
    expect(summary.files[0]!.deletions).toBe(4);
    expect(summary.files[0]!.heat).toBe(1);
  });

  it("derives quiet/stalled liveness, aggregates tokens without double-counting, and builds tool insights", () => {
    const rootThread = makeThread({
      threadId: ThreadId.make("thread-root"),
      runs: [
        {
          id: RunId.make("run-1"),
          threadId: ThreadId.make("thread-root"),
          ordinal: 1,
          status: "running",
          startedAt: dt(0),
          completedAt: null,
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
          completedAt: dt(5_000),
          tokenUsage: { usedTokens: 40_000, maxTokens: 200_000, updatedAt: "2026-12-09T10:00:05Z" },
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            inputTokens: 30_000,
            cachedInputTokens: 12_000,
            outputTokens: 2_500,
            reasoningTokens: 800,
            hasSubagents: true,
          },
        },
        {
          id: ProviderTurnId.make("turn-2"),
          threadId: ThreadId.make("thread-root"),
          nodeId: NodeId.make("node-root"),
          runAttemptId: RunAttemptId.make("att-1"),
          ordinal: 2,
          status: "completed",
          startedAt: dt(5_000),
          completedAt: dt(10_000),
          tokenUsage: { usedTokens: 65_000, maxTokens: 200_000, updatedAt: "2026-12-09T10:00:10Z" },
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            inputTokens: 25_000,
            cachedInputTokens: 20_000,
            outputTokens: 1_500,
            hasSubagents: false,
          },
        },
      ],
      items: [
        makeItem(1, {
          type: "command_execution",
          action: "command",
          commandProgram: "rg",
          exitCode: 1,
          status: "failed",
          startOffsetMs: 1_000,
          endOffsetMs: 1_200,
        }),
        makeItem(2, {
          type: "command_execution",
          action: "command",
          commandProgram: "git",
          exitCode: 0,
          startOffsetMs: 2_000,
          endOffsetMs: 2_500,
        }),
        makeItem(3, {
          type: "dynamic_tool",
          action: "skill",
          toolName: "Skill",
          skillName: "tdd",
          startOffsetMs: 3_000,
          endOffsetMs: 3_100,
        }),
        makeItem(4, {
          type: "dynamic_tool",
          action: "mcp",
          toolName: "mcp__github__get_pr",
          toolSourceName: "GitHub",
          startOffsetMs: 4_000,
          endOffsetMs: 4_500,
        }),
      ],
      subagents: [
        {
          id: NodeId.make("sub-quiet"),
          threadId: ThreadId.make("thread-root"),
          runId: RunId.make("run-1"),
          parentNodeId: NodeId.make("node-root"),
          origin: "app_owned",
          driver: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: ProviderInstanceId.make("claude"),
          childThreadId: null,
          title: "Slow worker",
          model: "claude-sonnet-4-6",
          status: "running",
          startedAt: dt(1_000),
          completedAt: null,
          updatedAt: dt(5_000),
        },
      ],
    });
    const trace: OrchestrationV2ThreadTrace = {
      rootThreadId: ThreadId.make("thread-root"),
      generatedAt: dt(10_000),
      maxDepth: 3,
      threads: [rootThread],
      truncated: false,
    };

    // 90s after last activity (4.5s / 5s) -> quiet
    const quietSummary = aggregateThreadTrace(trace, { nowMs: BASE_MS + 95_000 });
    expect(quietSummary.agents[0]!.liveness).toBe("quiet");
    expect(quietSummary.agents[1]!.liveness).toBe("quiet");

    // 6 minutes after last activity -> stalled
    const stalledSummary = aggregateThreadTrace(trace, { nowMs: BASE_MS + 6 * 60 * 1000 });
    expect(stalledSummary.agents[0]!.liveness).toBe("stalled");
    expect(stalledSummary.agents[1]!.liveness).toBe("stalled");

    // Tokens summed from turnTokenUsage (30k+2.5k + 25k+1.5k = 59k), peak context = 65k
    expect(quietSummary.tokens.inputTokens).toBe(55_000);
    expect(quietSummary.tokens.cachedInputTokens).toBe(32_000);
    expect(quietSummary.tokens.outputTokens).toBe(4_000);
    expect(quietSummary.tokens.totalTokens).toBe(59_000);
    expect(quietSummary.tokens.peakContextTokens).toBe(65_000);
    expect(quietSummary.tokens.maxContextTokens).toBe(200_000);

    // Counts and insights reflect grep exit-1 no-match nuance
    expect(quietSummary.counts.commands).toBe(2);
    expect(quietSummary.counts.failures).toBe(0);
    expect(quietSummary.counts.searchNoMatches).toBe(1);
    expect(quietSummary.counts.skills).toBe(1);
    expect(quietSummary.counts.mcp).toBe(1);
    expect(quietSummary.commandInsights.find((c) => c.program === "rg")?.noMatches).toBe(1);
    expect(quietSummary.commandInsights.find((c) => c.program === "rg")?.failures).toBe(0);
    expect(quietSummary.skillInsights).toEqual([
      { name: "tdd", sourceName: undefined, count: 1, failures: 0, totalDurationMs: 100 },
    ]);
    expect(quietSummary.mcpInsights).toEqual([
      {
        name: "mcp__github__get_pr",
        sourceName: "GitHub",
        count: 1,
        failures: 0,
        totalDurationMs: 500,
      },
    ]);
  });

  it("attributes provider-native subagent items via node hierarchy, handles workflows, and supports collapse and filter", () => {
    const rootThread = makeThread({
      threadId: ThreadId.make("thread-root"),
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
          completedAt: dt(10_000),
        },
        {
          id: NodeId.make("sub-native"),
          threadId: ThreadId.make("thread-root"),
          runId: RunId.make("run-1"),
          parentNodeId: NodeId.make("node-root"),
          rootNodeId: NodeId.make("node-root"),
          kind: "subagent",
          status: "completed",
          startedAt: dt(1_000),
          completedAt: dt(5_000),
        },
        {
          id: NodeId.make("node-native-tool"),
          threadId: ThreadId.make("thread-root"),
          runId: RunId.make("run-1"),
          parentNodeId: NodeId.make("sub-native"),
          rootNodeId: NodeId.make("node-root"),
          kind: "tool_call",
          status: "completed",
          startedAt: dt(2_000),
          completedAt: dt(3_000),
        },
      ],
      subagents: [
        {
          id: NodeId.make("sub-native"),
          threadId: ThreadId.make("thread-root"),
          runId: RunId.make("run-1"),
          parentNodeId: NodeId.make("node-root"),
          origin: "provider_native",
          driver: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: ProviderInstanceId.make("claude"),
          childThreadId: null,
          title: "Native scout",
          model: "claude-haiku-4-5",
          status: "completed",
          startedAt: dt(1_000),
          completedAt: dt(5_000),
          updatedAt: dt(5_000),
        },
        {
          id: NodeId.make("sub-wf"),
          threadId: ThreadId.make("thread-root"),
          runId: RunId.make("run-1"),
          parentNodeId: NodeId.make("node-root"),
          origin: "app_owned",
          driver: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: ProviderInstanceId.make("claude"),
          childThreadId: null,
          title: "Review workflow",
          model: "claude-sonnet-4-6",
          status: "completed",
          startedAt: dt(5_000),
          completedAt: dt(9_000),
          updatedAt: dt(9_000),
          workflowName: "PR Review",
          workflowAgents: [
            {
              index: 0,
              label: "Security auditor",
              state: "completed",
              phaseIndex: 0,
              phaseTitle: "Audit",
              totalTokens: 12_000,
              durationMs: 3_000,
              startedAt: BASE_MS + 5_500,
              completedAt: BASE_MS + 8_500,
            },
          ],
        },
      ],
      items: [
        makeItem(1, {
          nodeId: NodeId.make("node-root"),
          action: "edit",
          type: "file_change",
          filePaths: ["src/core.ts"],
          startOffsetMs: 500,
          endOffsetMs: 900,
        }),
        makeItem(2, {
          nodeId: NodeId.make("node-native-tool"),
          action: "read",
          filePaths: ["src/core.ts"],
          startOffsetMs: 2_000,
          endOffsetMs: 3_000,
        }),
      ],
    });
    const trace: OrchestrationV2ThreadTrace = {
      rootThreadId: ThreadId.make("thread-root"),
      generatedAt: dt(10_000),
      maxDepth: 3,
      threads: [rootThread],
      truncated: false,
    };

    const full = aggregateThreadTrace(trace, { nowMs: BASE_MS + 10_000 });
    // Root + Native scout + PR Review workflow + Security auditor = 4 agent rows
    expect(full.agents.map((a) => [a.title, a.depth])).toEqual([
      ["Main agent", 0],
      ["Native scout", 1],
      ["PR Review", 1],
      ["Security auditor · Audit", 2],
    ]);
    // Native tool item moved to Native scout lane (root keeps only its edit)
    expect(full.agents[0]!.marks.map((m) => m.action)).toEqual(["edit"]);
    expect(full.agents[1]!.marks.map((m) => m.action)).toEqual(["read"]);
    // Workflow child tokens rolled into global total
    expect(full.tokens.totalTokens).toBe(12_000);
    // File heatmap attributes both agents touching src/core.ts
    expect(full.files[0]!.agents).toHaveLength(2);

    // Collapsing root hides descendants from visible agents while keeping allAgentCount and global counts
    const collapsed = aggregateThreadTrace(trace, {
      nowMs: BASE_MS + 10_000,
      collapsedAgentIds: new Set([full.agents[0]!.id]),
    });
    expect(collapsed.agents).toHaveLength(1);
    expect(collapsed.allAgentCount).toBe(4);
    expect(collapsed.counts.reads).toBe(1);
    expect(collapsed.counts.edits).toBe(1);

    // Action filter limits rendered lane marks
    const editsOnly = aggregateThreadTrace(trace, {
      nowMs: BASE_MS + 10_000,
      actionFilter: "edit",
    });
    expect(editsOnly.agents[0]!.marks).toHaveLength(1);
    expect(editsOnly.agents[1]!.marks).toHaveLength(0);
  });

  it("merges live client projection onto an existing trace while preserving older historical items", () => {
    const historicalTrace: OrchestrationV2ThreadTrace = {
      rootThreadId: ThreadId.make("thread-root"),
      generatedAt: dt(5_000),
      maxDepth: 3,
      threads: [
        makeThread({
          threadId: ThreadId.make("thread-root"),
          items: [
            makeItem(1, {
              id: TurnItemId.make("item-old"),
              action: "read",
              filePaths: ["src/old.ts"],
              startOffsetMs: 0,
              endOffsetMs: 500,
            }),
          ],
        }),
      ],
      truncated: false,
    };

    const liveProjection = {
      thread: {
        id: ThreadId.make("thread-root"),
        projectId: ProjectId.make("project-1"),
        title: "Main agent (live)",
        providerInstanceId: ProviderInstanceId.make("claude"),
        modelSelection: {
          instanceId: ProviderInstanceId.make("claude"),
          model: "claude-opus-4-6",
        },
        activeProviderThreadId: null,
        createdAt: dt(0),
        updatedAt: dt(8_000),
      },
      runs: [
        {
          id: RunId.make("run-2"),
          threadId: ThreadId.make("thread-root"),
          ordinal: 2,
          status: "running",
          startedAt: dt(6_000),
          completedAt: null,
          createdAt: dt(6_000),
        },
      ],
      nodes: [],
      subagents: [],
      providerThreads: [],
      providerTurns: [],
      runtimeRequests: [],
      turnItems: [
        {
          id: TurnItemId.make("item-live"),
          threadId: ThreadId.make("thread-root"),
          runId: RunId.make("run-2"),
          nodeId: NodeId.make("node-root"),
          providerThreadId: ProviderThreadId.make("pt-1"),
          providerTurnId: ProviderTurnId.make("turn-2"),
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 2,
          type: "command_execution",
          status: "running",
          title: null,
          input: "vp test run",
          startedAt: dt(6_500),
          completedAt: null,
          updatedAt: dt(8_000),
        },
      ],
    } as unknown as LiveTraceProjectionSlice;

    const merged = mergeLiveProjectionIntoTrace(historicalTrace, liveProjection, BASE_MS + 9_000)!;
    expect(merged.threads[0]!.items.map((item) => item.id)).toEqual(["item-old", "item-live"]);
    const summary = aggregateThreadTrace(merged, { nowMs: BASE_MS + 9_000 });
    expect(summary.isActive).toBe(true);
    expect(summary.counts.reads).toBe(1);
    expect(summary.counts.commands).toBe(1);
    expect(summary.agents[0]!.marks[1]!.isActive).toBe(true);
  });

  it("nests same-thread nested subagents, deduplicates follow-ups, clamps terminal stale items, and builds DAG with critical path & file handoffs", () => {
    const rootThread = makeThread({
      threadId: ThreadId.make("thread-root"),
      runs: [
        {
          id: RunId.make("run-1"),
          threadId: ThreadId.make("thread-root"),
          ordinal: 1,
          status: "completed",
          startedAt: dt(0),
          completedAt: dt(30_000),
          createdAt: dt(0),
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
          completedAt: dt(30_000),
        },
        {
          id: NodeId.make("sub-outer"),
          threadId: ThreadId.make("thread-root"),
          runId: RunId.make("run-1"),
          parentNodeId: NodeId.make("node-root"),
          rootNodeId: NodeId.make("node-root"),
          kind: "subagent",
          status: "completed",
          startedAt: dt(2_000),
          completedAt: dt(22_000),
        },
        {
          id: NodeId.make("sub-nested"),
          threadId: ThreadId.make("thread-root"),
          runId: RunId.make("run-1"),
          parentNodeId: NodeId.make("sub-outer"),
          rootNodeId: NodeId.make("node-root"),
          kind: "subagent",
          status: "completed",
          startedAt: dt(5_000),
          completedAt: dt(18_000),
        },
      ],
      subagents: [
        {
          id: NodeId.make("sub-outer"),
          threadId: ThreadId.make("thread-root"),
          runId: RunId.make("run-1"),
          parentNodeId: NodeId.make("node-root"),
          origin: "provider_native",
          driver: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: ProviderInstanceId.make("claude"),
          childThreadId: ThreadId.make("thread-outer"),
          title: "Implementer",
          model: "claude-sonnet-4-6",
          status: "completed",
          progress: "Finished editing core.ts",
          startedAt: dt(2_000),
          completedAt: dt(22_000),
          updatedAt: dt(22_000),
        },
        // Follow-up reusing thread-outer must merge instead of spawning a ghost empty row
        {
          id: NodeId.make("sub-outer-followup"),
          threadId: ThreadId.make("thread-root"),
          runId: RunId.make("run-1"),
          parentNodeId: NodeId.make("node-root"),
          origin: "provider_native",
          driver: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: ProviderInstanceId.make("claude"),
          childThreadId: ThreadId.make("thread-outer"),
          title: "Implementer",
          model: "claude-sonnet-4-6",
          status: "completed",
          startedAt: dt(22_000),
          completedAt: dt(25_000),
          updatedAt: dt(25_000),
        },
        // Nested subagent stored on rootThread.subagents with parentNodeId === sub-outer
        {
          id: NodeId.make("sub-nested"),
          threadId: ThreadId.make("thread-root"),
          runId: RunId.make("run-1"),
          parentNodeId: NodeId.make("sub-outer"),
          origin: "provider_native",
          driver: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: ProviderInstanceId.make("claude"),
          childThreadId: ThreadId.make("thread-nested"),
          title: "Verifier",
          model: "claude-haiku-4-5",
          status: "completed",
          startedAt: dt(5_000),
          completedAt: dt(18_000),
          updatedAt: dt(18_000),
        },
      ],
      items: [],
    });

    const outerThread = makeThread({
      threadId: ThreadId.make("thread-outer"),
      parentThreadId: ThreadId.make("thread-root"),
      parentSubagentId: NodeId.make("sub-outer"),
      depth: 1,
      title: "Implementer",
      items: [
        makeItem(1, {
          id: TurnItemId.make("outer-edit"),
          threadId: ThreadId.make("thread-outer"),
          type: "file_change",
          action: "edit",
          filePaths: ["src/core.ts"],
          startOffsetMs: 3_000,
          endOffsetMs: 4_500,
        }),
        // Stale "running" item inside an already-completed subagent must be clamped, not stretch axis to nowMs
        makeItem(2, {
          id: TurnItemId.make("outer-stale"),
          threadId: ThreadId.make("thread-outer"),
          action: "read",
          status: "running",
          filePaths: ["src/other.ts"],
          startOffsetMs: 24_000,
          endOffsetMs: 24_000,
        }),
      ],
    });

    const nestedThread = makeThread({
      threadId: ThreadId.make("thread-nested"),
      parentThreadId: ThreadId.make("thread-root"),
      parentSubagentId: NodeId.make("sub-nested"),
      depth: 1,
      title: "Verifier",
      items: [
        makeItem(1, {
          id: TurnItemId.make("nested-read"),
          threadId: ThreadId.make("thread-nested"),
          action: "read",
          filePaths: ["src/core.ts"],
          startOffsetMs: 6_000,
          endOffsetMs: 7_000,
        }),
      ],
    });

    // Lineage-only pure-reply child thread (no tool calls, only reasoning + assistant reply)
    const lineageThread = makeThread({
      threadId: ThreadId.make("thread-lineage"),
      parentThreadId: ThreadId.make("thread-root"),
      parentSubagentId: null,
      depth: 1,
      title: "Reviewer",
      items: [
        makeItem(1, {
          id: TurnItemId.make("rev-think"),
          threadId: ThreadId.make("thread-lineage"),
          type: "reasoning",
          action: "reasoning",
          title: "Evaluating architecture",
          startOffsetMs: 10_000,
          endOffsetMs: 12_000,
        }),
        makeItem(2, {
          id: TurnItemId.make("rev-reply"),
          threadId: ThreadId.make("thread-lineage"),
          type: "assistant_message",
          action: "assistant",
          title: "Assistant response",
          startOffsetMs: 12_000,
          endOffsetMs: 13_000,
        }),
      ],
    });

    const trace: OrchestrationV2ThreadTrace = {
      rootThreadId: ThreadId.make("thread-root"),
      generatedAt: dt(30_000),
      maxDepth: 3,
      threads: [rootThread, outerThread, nestedThread, lineageThread],
      truncated: false,
    };

    // Simulate viewing 2 hours later: settled trace must remain settled and NOT stretch to +2h!
    const summary = aggregateThreadTrace(trace, {
      nowMs: BASE_MS + 2 * 60 * 60 * 1000,
    });

    expect(summary.isActive).toBe(false);
    expect(summary.axis.gaps).toHaveLength(0);
    // Deduplicated outer + nested under outer + lineage-only child = 4 agents total (no ghost duplicate!)
    expect(summary.allAgents.map((a) => [a.title, a.depth])).toEqual([
      ["Main agent", 0],
      ["Implementer", 1],
      ["Verifier", 2],
      ["Reviewer", 1],
    ]);

    const outer = summary.allAgents.find((a) => a.title === "Implementer")!;
    const nested = summary.allAgents.find((a) => a.title === "Verifier")!;
    const reviewer = summary.allAgents.find((a) => a.title === "Reviewer")!;

    expect(outer.liveness).toBe("completed");
    expect(outer.progress).toBe("Finished editing core.ts");
    expect(outer.counts.totalTools).toBe(2);
    expect(outer.localMarks).toHaveLength(2);
    expect(nested.parentId).toBe(outer.id);

    // Pure-reply subagent still exposes its reasoning + reply in allTaskEntries and localMarks!
    expect(reviewer.counts.totalTools).toBe(0);
    expect(reviewer.allTaskEntries).toHaveLength(2);
    expect(reviewer.localMarks).toHaveLength(2);

    // DAG includes spawn edges, critical path (Main -> Implementer -> Verifier), and causal file handoff edge!
    expect(summary.dag.nodes).toHaveLength(4);
    expect(summary.dag.criticalPathNodeIds).toEqual([
      summary.allAgents[0]!.id,
      outer.id,
      nested.id,
    ]);
    const fileHandoff = summary.dag.edges.find((e) => e.kind === "file_handoff");
    expect(fileHandoff).toBeDefined();
    expect(fileHandoff!.sourceId).toBe(outer.id);
    expect(fileHandoff!.targetId).toBe(nested.id);
    expect(fileHandoff!.files).toEqual(["src/core.ts"]);

    // Pure DAG layout works cleanly in both TB and LR orientations
    const tbLayout = computeTraceDagLayout(summary.dag, {
      direction: "TB",
      showFileHandoffs: true,
    });
    expect(tbLayout.nodes).toHaveLength(4);
    expect(tbLayout.width).toBeGreaterThan(200);
    expect(tbLayout.height).toBeGreaterThan(200);
    expect(tbLayout.edges.some((e) => e.edge.kind === "file_handoff")).toBe(true);

    const lrLayout = computeTraceDagLayout(summary.dag, {
      direction: "LR",
      showFileHandoffs: false,
    });
    expect(lrLayout.nodes).toHaveLength(4);
    expect(lrLayout.edges.some((e) => e.edge.kind === "file_handoff")).toBe(false);
    const lrRoot = lrLayout.nodes.find((n) => n.node.kind === "root")!;
    const lrOuter = lrLayout.nodes.find((n) => n.node.id === outer.id)!;
    const lrNested = lrLayout.nodes.find((n) => n.node.id === nested.id)!;
    expect(lrOuter.x).toBeGreaterThan(lrRoot.x);
    expect(lrNested.x).toBeGreaterThan(lrOuter.x);
  });

  it("overlays live child thread projections into trace immediately and supports multi-phase workflow DAG edges", () => {
    const baseTrace: OrchestrationV2ThreadTrace = {
      rootThreadId: ThreadId.make("thread-root"),
      generatedAt: dt(10_000),
      maxDepth: 3,
      threads: [
        makeThread({
          threadId: ThreadId.make("thread-root"),
          subagents: [
            {
              id: NodeId.make("sub-wf"),
              threadId: ThreadId.make("thread-root"),
              runId: RunId.make("run-1"),
              parentNodeId: NodeId.make("node-root"),
              origin: "provider_native",
              driver: ProviderDriverKind.make("claudeAgent"),
              providerInstanceId: ProviderInstanceId.make("claude"),
              childThreadId: null,
              title: "Release Pipeline",
              model: "claude-sonnet-4-6",
              status: "completed",
              startedAt: dt(0),
              completedAt: dt(20_000),
              updatedAt: dt(20_000),
              workflowName: "Release Pipeline",
              workflowAgents: [
                {
                  index: 0,
                  label: "Scout",
                  state: "completed",
                  phaseIndex: 0,
                  phaseTitle: "Plan",
                  toolCalls: 7,
                  startedAt: BASE_MS + 1_000,
                  completedAt: BASE_MS + 8_000,
                },
                {
                  index: 1,
                  label: "Builder",
                  state: "completed",
                  phaseIndex: 1,
                  phaseTitle: "Build",
                  childThreadId: ThreadId.make("thread-builder"),
                  startedAt: BASE_MS + 8_500,
                  completedAt: BASE_MS + 19_000,
                },
              ],
            },
          ],
        }),
      ],
      truncated: false,
    };

    const liveChildSlice = {
      thread: {
        id: ThreadId.make("thread-builder"),
        title: "Builder",
        providerInstanceId: ProviderInstanceId.make("claude"),
        modelSelection: {
          instanceId: ProviderInstanceId.make("claude"),
          model: "claude-sonnet-4-6",
        },
        activeProviderThreadId: null,
        createdAt: dt(8_500),
        updatedAt: dt(19_000),
      },
      runs: [],
      nodes: [],
      subagents: [],
      providerThreads: [],
      providerTurns: [],
      runtimeRequests: [],
      turnItems: [
        {
          id: TurnItemId.make("builder-cmd"),
          threadId: ThreadId.make("thread-builder"),
          runId: null,
          nodeId: NodeId.make("node-b"),
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          type: "command_execution",
          status: "completed",
          title: null,
          input: "pnpm build",
          exitCode: 0,
          startedAt: dt(9_000),
          completedAt: dt(15_000),
          updatedAt: dt(15_000),
        },
      ],
    } as unknown as LiveTraceProjectionSlice;

    const merged = mergeLiveProjectionIntoTrace(
      baseTrace,
      null,
      BASE_MS + 20_000,
      new Map([[ThreadId.make("thread-builder"), liveChildSlice]]),
    )!;
    const summary = aggregateThreadTrace(merged, { nowMs: BASE_MS + 20_000 });

    // Opaque Phase 0 workflow agent exposes its reported toolCalls (7); Phase 1 has live child command (1) -> total 8!
    expect(summary.counts.totalTools).toBe(8);
    const phaseEdge = summary.dag.edges.find((e) => e.kind === "phase");
    expect(phaseEdge).toBeDefined();
    expect(phaseEdge!.isOnCriticalPath).toBe(true);
    expect(phaseEdge!.label).toBe("Build");
  });
});
