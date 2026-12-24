import { describe, expect, it } from "vite-plus/test";
import {
  EnvironmentId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  AGENT_SWIMLANE_GEOMETRY,
  agentSwimlaneActivityLabel,
  agentSwimlaneConnectorPath,
  agentSwimlaneElapsedMs,
  agentSwimlaneMark,
  agentSwimlanePlayhead,
  agentSwimlaneScale,
  agentSwimlaneTimelineText,
  deriveAgentSwimlane,
  formatAgentSwimlaneRuntime,
  formatSwimlaneOffset,
  layoutAgentSwimlane,
} from "./agentSwimlane.ts";
import { deriveThreadSubagentsOverview } from "./threadSubagents.ts";

const T0 = Date.parse("2026-06-20T00:00:00.000Z");
const at = (seconds: number) => DateTime.makeUnsafe(T0 + seconds * 1000);
const environmentId = EnvironmentId.make("env-1");

function agent(
  id: string,
  start: number | null,
  end: number | null,
  overrides: Partial<OrchestrationV2Subagent> = {},
): OrchestrationV2Subagent {
  return {
    id: NodeId.make(id),
    threadId: ThreadId.make("thread-1"),
    runId: RunId.make("run-1"),
    parentNodeId: NodeId.make("root"),
    origin: "provider_native",
    createdBy: "agent",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerThreadId: null,
    childThreadId: ThreadId.make(`child-${id}`),
    nativeTaskRef: null,
    prompt: "Do the thing",
    title: id,
    model: null,
    status: start === null ? "pending" : end === null ? "running" : "completed",
    result: null,
    startedAt: start === null ? null : at(start),
    completedAt: end === null ? null : at(end),
    updatedAt: at(end ?? start ?? 0),
    ...overrides,
  };
}

const run = (
  ordinal: number,
  start: number,
  end: number | null,
  extra: Record<string, unknown> = {},
) =>
  ({
    id: RunId.make(`run-${ordinal}`),
    ordinal,
    status: end === null ? "running" : "completed",
    startedAt: at(start),
    completedAt: end === null ? null : at(end),
    userMessageId: `message-${ordinal}`,
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt",
      options: [{ id: "reasoningEffort", value: "high" }],
    },
    ...extra,
  }) as never;

function swimlane(
  runs: ReadonlyArray<never>,
  subagents: ReadonlyArray<OrchestrationV2Subagent>,
  extra: Partial<Parameters<typeof deriveAgentSwimlane>[0]> = {},
) {
  const overview = deriveThreadSubagentsOverview({
    currentThreadId: ThreadId.make("thread-1"),
    projection: { runs, subagents },
    shells: [],
  });
  return deriveAgentSwimlane({
    title: "Ship it",
    projection: { runs, messages: [] },
    rows: overview.primaryRows,
    environmentId,
    ...extra,
  });
}

const spans = (model: ReturnType<typeof swimlane>) =>
  model?.steps.map((step) => [
    step.id,
    step.lane,
    (step.startMs - T0) / 1000,
    step.endMs === null ? null : (step.endMs - T0) / 1000,
  ]);

describe("deriveAgentSwimlane", () => {
  it("gives the orchestrator the time around its agents and links each hand-over", () => {
    const model = swimlane(
      [run(1, 0, null)],
      [agent("a", 4, 10), agent("b", 6, 12), agent("c", 7, 9, { parentNodeId: NodeId.make("a") })],
    );

    expect(spans(model)).toEqual([
      ["orchestrator:0", 0, 0, 4],
      ["orchestrator:1", 0, 12, null],
      ["thread:child-a", 1, 4, 10],
      ["thread:child-b", 2, 6, 12],
      ["thread:child-c", 3, 7, 9],
    ]);
    expect(model?.handoffs.map((h) => [h.id, h.fromStepId, h.toStepId, h.reached])).toEqual([
      ["delegate:thread:child-a", "orchestrator:0", "thread:child-a", true],
      ["return:thread:child-a", "thread:child-a", "orchestrator:1", true],
      ["delegate:thread:child-b", "orchestrator:0", "thread:child-b", true],
      ["return:thread:child-b", "thread:child-b", "orchestrator:1", true],
      ["delegate:thread:child-c", "thread:child-a", "thread:child-c", true],
    ]);
    expect(model).toMatchObject({
      doneSteps: 4,
      totalSteps: 5,
      doneHandoffs: 5,
      totalHandoffs: 5,
      progress: 0.8,
      running: true,
      outcome: null,
      effort: { label: "High", level: 3 },
    });
    expect(agentSwimlaneActivityLabel(model!)).toBe("Orchestrator");
  });

  it("keeps lanes in place as agents settle and names the ones at work", () => {
    const model = swimlane(
      [run(1, 0, null)],
      [agent("a", 1, 3), agent("b", 2, null), agent("c", null, null)],
    );

    expect(model?.agents.map((entry) => [entry.name, entry.started, entry.active])).toEqual([
      ["Orchestrator", true, false],
      ["a", true, false],
      ["b", true, true],
      ["c", false, false],
    ]);
    expect(agentSwimlaneActivityLabel(model!)).toBe("b");
    expect([model?.doneHandoffs, model?.totalHandoffs]).toEqual([3, 6]);
  });

  it("follows the run that delivers the results, and leaves once a new message moves on", () => {
    const subagents = [agent("a", 1, 8)];
    const delivered = run(2, 9, 12, { delegatedCompletion: {} });

    const model = swimlane([run(1, 0, 2), delivered], subagents);
    expect(spans(model)).toEqual([
      ["orchestrator:0", 0, 0, 1],
      ["orchestrator:1", 0, 9, 12],
      ["thread:child-a", 1, 1, 8],
    ]);
    expect(model).toMatchObject({ running: false, outcome: "completed", progress: 1 });
    expect(agentSwimlaneElapsedMs(model!, T0 + 60_000)).toBe(12_000);

    expect(swimlane([run(1, 0, 2), delivered, run(3, 20, null)], subagents)).toBeNull();
    expect(swimlane([run(1, 0, null)], [])).toBeNull();
  });

  it("marks the agent that waits on the user", () => {
    const model = swimlane([run(1, 0, null)], [agent("a", 1, null)], {
      childInputs: [{ environmentId, id: ThreadId.make("child-a"), hasPendingApprovals: true }],
    });
    expect(model?.steps.map((step) => step.attention)).toEqual([null, "approval"]);
  });

  it("copies as a timeline in start order", () => {
    const model = swimlane([run(1, 0, null)], [agent("a", 65, null)]);
    expect(agentSwimlaneTimelineText(model!)).toBe(
      ["Ship it", "", "0:00–1:05  Orchestrator: Plan", "1:05–…  a"].join("\n"),
    );
  });
});

describe("swimlane geometry", () => {
  const model = swimlane(
    [run(1, 0, null)],
    [agent("a", 0, 1), agent("b", 2, 3), agent("late", 40, null)],
  )!;

  it("never overlaps two bars of a lane", () => {
    const { bars } = layoutAgentSwimlane(model, { viewportWidth: 640, scale: 0 });
    const own = bars.filter((bar) => bar.step.lane === 0);
    for (const [index, bar] of own.entries()) {
      const next = own[index + 1];
      if (next) expect(bar.x + bar.width).toBeLessThan(next.x);
    }
  });

  it("ends every connector on its target bar", () => {
    const layout = layoutAgentSwimlane(model, { viewportWidth: 640, scale: 0 });
    expect(layout.connectors.length).toBeGreaterThan(0);
    for (const connector of layout.connectors) {
      const handoff = model.handoffs.find((entry) => entry.id === connector.id)!;
      const target = layout.bars.find((bar) => bar.step.id === handoff.toStepId)!;
      const [x, y] = connector.points.at(-1)!;
      expect(x).toBeGreaterThanOrEqual(target.x);
      expect(x).toBeLessThanOrEqual(target.x + target.width);
      expect(y).toBeGreaterThanOrEqual(target.y);
      expect(y).toBeLessThanOrEqual(target.y + AGENT_SWIMLANE_GEOMETRY.barHeight);
      expect(agentSwimlaneConnectorPath(connector.points)).not.toContain("NaN");
    }
  });

  it("zooms out as a run grows and pans to keep the playhead in view", () => {
    expect([0, 84_000, 85_000, 3 * 3_600_000].map(agentSwimlaneScale)).toEqual([0, 0, 1, 6]);
    const layout = layoutAgentSwimlane(model, { viewportWidth: 640, scale: 0 });
    const early = agentSwimlanePlayhead(layout, {
      elapsedMs: 1000,
      viewportWidth: 640,
      running: true,
    });
    expect(early.scrollX).toBe(0);
    const later = agentSwimlanePlayhead(layout, {
      elapsedMs: 80_000,
      viewportWidth: 640,
      running: true,
    });
    expect(later.x - later.scrollX).toBeCloseTo(640 * 0.62);
  });
});

it("formats runtimes, axis labels and marks", () => {
  expect([15_400, 84_000, 7_500_000].map((ms) => formatAgentSwimlaneRuntime(ms))).toEqual([
    "15 s",
    "1m 24s",
    "2h 05m",
  ]);
  expect([5, 750, 3900].map(formatSwimlaneOffset)).toEqual(["0:05", "12:30", "1:05:00"]);
  expect(agentSwimlaneMark(0).dots).toHaveLength(5);
  expect(agentSwimlaneMark(1)).toEqual(agentSwimlaneMark(1));
  expect(agentSwimlaneMark(1)).not.toEqual(agentSwimlaneMark(2));
});
