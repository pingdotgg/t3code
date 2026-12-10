import { describe, expect, it } from "vite-plus/test";

import {
  failedClaudeWorkflowAttempts,
  mergeClaudeWorkflowProgress,
} from "./claudeWorkflowProgress.ts";

const snapshotFrame = (
  entries: ReadonlyArray<Record<string, unknown>>,
  usage?: Record<string, number>,
) => ({
  type: "system",
  subtype: "task_progress",
  task_id: "w1",
  description: "Alpha: alpha:one",
  workflow_progress: entries,
  ...(usage === undefined ? {} : { usage }),
});

const phase = (index: number, title: string) => ({ type: "workflow_phase", index, title });

const agent = (overrides: Record<string, unknown>) => ({
  type: "workflow_agent",
  index: 1,
  label: "alpha:one",
  state: "start",
  phaseIndex: 1,
  phaseTitle: "Alpha",
  ...overrides,
});

describe("mergeClaudeWorkflowProgress", () => {
  it("maps provider agent states and per-member metrics", () => {
    const workflow = mergeClaudeWorkflowProgress({
      previous: undefined,
      message: snapshotFrame([
        phase(1, "Alpha"),
        agent({
          state: "done",
          agentId: "a1",
          model: "claude-opus-5[1m]",
          attempt: 2,
          tokens: 71_141,
          toolCalls: 3,
          durationMs: 1277,
          startedAt: 1_700_000_000_000,
          lastProgressAt: 1_700_000_004_432,
          queuedAt: 1_699_999_999_000,
          promptPreview: "Reply with exactly: A1",
          resultPreview: "A1",
        }),
        agent({ index: 2, label: "alpha:two", state: "queued", lastProgressAt: 1000 }),
        agent({ index: 3, state: "progress", lastProgressAt: 2000 }),
      ]),
    });
    expect(workflow?.phases).toEqual([{ index: 1, title: "Alpha" }]);
    expect(workflow?.agents[0]).toEqual({
      index: 1,
      label: "alpha:one",
      agentId: "a1",
      state: "completed",
      phaseIndex: 1,
      phaseTitle: "Alpha",
      model: "claude-opus-5[1m]",
      attempt: 2,
      totalTokens: 71_141,
      toolCalls: 3,
      durationMs: 1277,
      queuedAt: 1_699_999_999_000,
      startedAt: 1_700_000_000_000,
      completedAt: 1_700_000_004_432,
      prompt: "Reply with exactly: A1",
      result: "A1",
    });
    expect(workflow?.agents[1]?.state).toBe("queued");
    expect(workflow?.agents[1]).not.toHaveProperty("completedAt");
    expect(workflow?.agents[2]).not.toHaveProperty("completedAt");
  });

  it("keeps the roster through a usage-only frame", () => {
    const first = mergeClaudeWorkflowProgress({
      previous: undefined,
      name: "probe-wf",
      message: snapshotFrame([phase(1, "Alpha"), agent({})], {
        total_tokens: 100,
        tool_uses: 1,
        duration_ms: 40,
      }),
    });
    const second = mergeClaudeWorkflowProgress({
      previous: first,
      message: snapshotFrame([], { total_tokens: 250, tool_uses: 2, duration_ms: 900 }),
    });
    expect(second?.agents).toHaveLength(1);
    expect(second?.phases).toHaveLength(1);
    expect(second?.name).toBe("probe-wf");
    expect(second?.totalTokens).toBe(250);
  });

  it.each([
    ["done", "start"],
    ["start", "queued"],
  ])("keeps member state when the same attempt regresses from %s to %s", (state, staleState) => {
    const first = mergeClaudeWorkflowProgress({
      previous: undefined,
      message: snapshotFrame([
        agent({ state, attempt: 2, startedAt: 1010, resultPreview: "Current result" }),
      ]),
    });
    const second = mergeClaudeWorkflowProgress({
      previous: first,
      message: snapshotFrame([
        agent({ state: staleState, attempt: 2, startedAt: 1010, resultPreview: "Old result" }),
      ]),
    });
    expect(second?.agents).toEqual(first?.agents);
  });

  it("retains member fields omitted by a later frame in the same attempt", () => {
    const first = mergeClaudeWorkflowProgress({
      previous: undefined,
      message: snapshotFrame([
        agent({
          attempt: 2,
          model: "claude-opus-5[1m]",
          promptPreview: "Current prompt",
          tokens: 100,
        }),
      ]),
    });
    const second = mergeClaudeWorkflowProgress({
      previous: first && {
        ...first,
        agents: first.agents.map((member) => ({ ...member, effort: "xhigh", speed: "standard" })),
      },
      message: snapshotFrame([agent({ state: "done", resultPreview: "Current result" })]),
    });
    expect(second?.agents[0]).toMatchObject({
      state: "completed",
      attempt: 2,
      prompt: "Current prompt",
      result: "Current result",
      totalTokens: 100,
      model: "claude-opus-5[1m]",
      effort: "xhigh",
      speed: "standard",
    });
  });

  it("marks a failed member stopped on Claude's reason, or once a local Stop took effect", () => {
    const before = mergeClaudeWorkflowProgress({
      previous: undefined,
      message: snapshotFrame([
        agent({ state: "error", startedAt: 1010 }),
        agent({ index: 2, startedAt: 1010 }),
        agent({ index: 3, startedAt: 1010 }),
      ]),
    });
    // Member 2 carries Claude's reason; member 3 comes from a version that sends none.
    const pending = mergeClaudeWorkflowProgress({
      previous: before,
      message: snapshotFrame([
        agent({ index: 2, state: "error", endedWithRun: "stopped", startedAt: 1010 }),
        agent({ index: 3, state: "error", startedAt: 1010 }),
      ]),
    });
    expect(pending?.agents.map((member) => member.stopped)).toEqual([undefined, true, undefined]);
    // The failure seen before the request stays a failure.
    const accepted = mergeClaudeWorkflowProgress({
      previous: pending,
      failedBeforeStop: failedClaudeWorkflowAttempts(before!),
      message: snapshotFrame([]),
    });
    expect(accepted?.agents.map((member) => member.stopped)).toEqual([undefined, true, true]);
    const retried = mergeClaudeWorkflowProgress({
      previous: accepted,
      message: snapshotFrame([agent({ index: 2, attempt: 2, startedAt: 1010 })]),
    });
    expect(retried?.agents[1]).toMatchObject({ state: "running", attempt: 2 });
    expect(retried?.agents[1]).not.toHaveProperty("stopped");
  });

  it("raises a known member's tool count between snapshots and never lowers it in an attempt", () => {
    const toolCalls = (entries: ReadonlyArray<Record<string, number>>) => ({
      type: "system",
      subtype: "task_progress",
      task_id: "w1",
      workflow_agent_tool_calls: entries,
    });
    const first = mergeClaudeWorkflowProgress({
      previous: undefined,
      message: snapshotFrame([
        agent({ startedAt: 1010 }),
        agent({ index: 2, state: "done", toolCalls: 4, startedAt: 1010 }),
      ]),
    });
    const second = mergeClaudeWorkflowProgress({
      previous: first,
      message: toolCalls([
        { index: 1, toolCalls: 3 },
        { index: 2, toolCalls: 1 },
        { index: 9, toolCalls: 1 },
      ]),
    });
    expect(second?.agents).toEqual([{ ...first?.agents[0], toolCalls: 3 }, first?.agents[1]]);
    // A throttled snapshot trails the count; a retry starts over.
    const snapshotCount = (attempt: number) =>
      mergeClaudeWorkflowProgress({
        previous: second,
        message: snapshotFrame([agent({ attempt, toolCalls: 2, startedAt: 1010 })]),
      })?.agents[0]?.toolCalls;
    expect([snapshotCount(1), snapshotCount(2)]).toEqual([3, 2]);
    // The counts alone do not make an ordinary task a workflow.
    expect(
      mergeClaudeWorkflowProgress({
        previous: undefined,
        message: toolCalls([{ index: 1, toolCalls: 2 }]),
      }),
    ).toBeUndefined();
  });
});
