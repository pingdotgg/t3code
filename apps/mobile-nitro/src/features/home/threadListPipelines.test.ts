import { indexPipelineLiveRuns } from "@t3tools/client-runtime/state/pipeline-nesting";
import {
  presentThreadShell,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  buildPipelineThreadListItems,
  buildPipelineThreadListListItems,
  possiblyStuckThreadKeys,
  resolvePipelineRowStatus,
} from "./threadListPipelines.ts";

const environmentId = EnvironmentId.make("environment-1");
const NOW = "2026-06-02T00:00:00.000Z";

function makeThread(
  input: Partial<EnvironmentThreadShell> & Pick<EnvironmentThreadShell, "id" | "title">,
): EnvironmentThreadShell {
  const providerInstanceId = ProviderInstanceId.make("codex");
  const at = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
  const shell = presentThreadShell(environmentId, {
    id: input.id,
    projectId: ProjectId.make("project-test"),
    title: input.title,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: input.id, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "mobile",
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: at,
    updatedAt: at,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
  });
  return { ...shell, ...input };
}

const run = { runId: "run-1" as never };
const flowKey = `${environmentId}:flow`;

describe("buildPipelineThreadListItems", () => {
  it("lists a pipeline's steps under its parent, collapsed to the open step by default", () => {
    const parent = (patch: Partial<EnvironmentThreadShell> = {}) =>
      makeThread({
        id: ThreadId.make("flow"),
        title: "Flow: flow",
        createdAt: "2026-06-01T00:00:00.000Z",
        pipeline: { ...run, stepId: null },
        ...patch,
      });
    const step = (id: string, createdAt: string, patch: Partial<EnvironmentThreadShell> = {}) =>
      makeThread({
        id: ThreadId.make(id),
        title: `Flow · ${id}`,
        createdAt,
        pipeline: { ...run, stepId: id as never },
        ...patch,
      });
    const steps = [
      step("two", "2026-06-01T00:02:00.000Z"),
      step("one", "2026-06-01T00:01:00.000Z", { settledOverride: "settled" }),
    ];
    const build = (
      threads: EnvironmentThreadShell[],
      options: { expanded?: boolean; selectedThreadKey?: string } = {},
    ) =>
      buildPipelineThreadListItems({
        threads,
        environmentId: null,
        searchQuery: "",
        now: NOW,
        expandedPipelineKeys: options.expanded ? [flowKey] : [],
        selectedThreadKey: options.selectedThreadKey ?? null,
      });

    const collapsed = build([parent(), ...steps]);
    expect(collapsed.items.map((item) => item.thread.id)).toEqual(["flow"]);
    expect(collapsed.items[0]?.pipelineExpanded).toBe(false);
    expect(collapsed.items[0]?.pipelineProgress).toEqual([
      { stepId: "one", status: "completed" },
      { stepId: "two", status: "completed" },
    ]);
    const open = build([parent(), ...steps], { selectedThreadKey: `${environmentId}:two` });
    expect(open.items.map((item) => [item.thread.id, item.isLastStep])).toEqual([
      ["flow", undefined],
      ["two", true],
    ]);

    // A newer step lifts the run; steps keep step order and ignore their own settled state.
    const expanded = build(
      [
        makeThread({
          id: ThreadId.make("older"),
          title: "Older",
          createdAt: "2026-06-01T00:00:30.000Z",
        }),
        parent(),
        ...steps,
      ],
      { expanded: true },
    );
    expect(expanded.items.map((item) => [item.thread.id, item.nested ?? false])).toEqual([
      ["flow", false],
      ["one", true],
      ["two", true],
      ["older", false],
    ]);

    // Settling the parent moves the whole run to the settled shelf.
    const settled = build([parent({ settledOverride: "settled" }), ...steps], { expanded: true });
    expect(settled.items.map((item) => item.thread.id)).toEqual(["flow", "one", "two"]);
    expect([settled.settledShelfHeaderIndex, settled.settledCount]).toEqual([0, 1]);

    // Without the parent in the list the steps stay top-level.
    expect(build(steps).items.map((item) => item.nested)).toEqual([undefined, undefined]);
  });

  it("marks the step a paused run waits on and folds earlier attempts after a rerun", () => {
    const flow = makeThread({
      id: ThreadId.make("flow"),
      title: "Flow: x",
      pipeline: { ...run, stepId: null },
    });
    const step = (id: string, stepId: string, createdAt: string) =>
      makeThread({
        id: ThreadId.make(id),
        title: `Flow · ${stepId}`,
        createdAt,
        pipeline: { ...run, stepId: stepId as never },
      });
    const pipelineRuns = indexPipelineLiveRuns([
      {
        environmentId,
        runs: [
          {
            id: "run-1" as never,
            status: "paused",
            currentStepIndex: 0,
            steps: [
              { stepId: "plan", name: "Plan", status: "running", childThreadId: "plan-2" },
              { stepId: "build", name: "Build", status: "pending", childThreadId: null },
            ],
          } as never,
        ],
      },
    ]);
    const build = (expandedPipelineKeys: string[]) =>
      buildPipelineThreadListItems({
        threads: [
          flow,
          step("plan-1", "plan", "2026-06-01T00:01:00.000Z"),
          step("build-1", "build", "2026-06-01T00:02:00.000Z"),
          step("plan-2", "plan", "2026-06-01T00:03:00.000Z"),
        ],
        environmentId: null,
        searchQuery: "",
        now: NOW,
        pipelineRuns,
        expandedPipelineKeys,
      });

    const folded = build([flowKey]);
    expect(
      folded.items.map((item) => [
        item.thread.id,
        item.stepStatus ?? null,
        item.suppressUnseenDone ?? false,
        item.earlierFold?.count ?? null,
      ]),
    ).toEqual([
      ["flow", "input", false, null],
      ["plan-2", "input", false, null],
      ["build-1", null, true, null],
      ["flow", null, false, 1],
    ]);
    expect(folded.items[0]?.attentionTarget?.id).toBe("plan-2");
    expect(folded.items[0]?.attentionLabel).toBe("Plan");

    const open = build([flowKey, `${flowKey}#earlier`]);
    expect(
      open.items.slice(3).map((item) => [item.thread.id, item.earlierAttempt ?? null]),
    ).toEqual([
      ["flow", null],
      ["plan-1", 1],
    ]);
    // The fold row shares its parent's thread, so it needs a key of its own.
    const keys = buildPipelineThreadListListItems({ items: open.items, pendingTasks: [] }).map(
      (entry) => entry.key,
    );
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("keeps a pipeline on the Working shelf while any step works, and off it while paused", () => {
    const flow = makeThread({
      id: ThreadId.make("flow"),
      title: "Flow: x",
      pipeline: { ...run, stepId: null },
    });
    const step = makeThread({
      id: ThreadId.make("one"),
      title: "Flow · one",
      createdAt: "2026-06-01T00:01:00.000Z",
      pipeline: { ...run, stepId: "one" as never },
    });
    const build = (working: ReadonlySet<string>, status?: "running" | "paused") =>
      buildPipelineThreadListItems({
        threads: [flow, step],
        environmentId: null,
        searchQuery: "",
        now: NOW,
        workingShelfEnabled: true,
        workingShelfExpanded: true,
        expandedPipelineKeys: [flowKey],
        isWorking: (thread) => working.has(thread.id),
        pipelineRuns: indexPipelineLiveRuns([
          {
            environmentId,
            runs: status
              ? [
                  {
                    id: "run-1" as never,
                    status,
                    steps: [{ stepId: "one" as never, name: "Plan" }],
                  } as never,
                ]
              : [],
          },
        ]),
      });

    const running = build(new Set(["one"]));
    expect([running.workingCount, running.workingShelfHeaderIndex]).toEqual([1, 0]);
    expect(running.items.map((item) => item.thread.id)).toEqual(["flow", "one"]);
    expect(build(new Set()).workingCount).toBe(0);

    const paused = build(new Set(["one"]), "paused");
    expect(paused.workingCount).toBe(0);
    expect(paused.items.map((item) => item.stepStatus)).toEqual(["input", undefined]);
    expect(paused.items.map((item) => item.stepLabel)).toEqual([undefined, "Plan"]);
  });

  it("lists a thread whose background work outlived the threshold on the Possibly stuck shelf", () => {
    const withWork = (id: string, endedAt: string, taskId = "dev-server") =>
      makeThread({
        id: ThreadId.make(id),
        title: id,
        runtime: null,
        latestRun: { completedAt: endedAt } as never,
        pendingBackgroundTasks: [{ taskId, kind: "command" }],
      });
    const threads = [
      withWork("stale", "2026-06-01T20:00:00.000Z"),
      withWork("fresh", "2026-06-01T23:00:00.000Z"),
      withWork("watching", "2026-06-01T20:00:00.000Z", "pull-request-watch:github.com/o/r#1"),
    ];
    const build = (afterHours: number) =>
      buildPipelineThreadListItems({
        threads,
        environmentId: null,
        searchQuery: "",
        now: NOW,
        stuckThreadKeys: new Set(
          possiblyStuckThreadKeys(threads, () => ({ nowMs: Date.parse(NOW), afterHours })),
        ),
        stuckShelfExpanded: true,
      });

    const layout = build(2);
    expect(layout.stuckCount).toBe(1);
    expect(layout.items.map((item) => [item.thread.id, item.possiblyStuck === true])).toEqual([
      ["fresh", false],
      ["watching", false],
      ["stale", true],
    ]);
    expect(layout.stuckShelfHeaderIndex).toBe(2);
    expect(resolvePipelineRowStatus(layout.items[2]!.thread, true)).toBe("stuck");
    expect(
      buildPipelineThreadListListItems({
        items: layout.items,
        pendingTasks: [],
        stuckCount: layout.stuckCount,
        stuckShelfExpanded: true,
        stuckShelfHeaderIndex: layout.stuckShelfHeaderIndex,
      }).map((entry) => entry.key),
    ).toEqual([
      `v2-thread:${environmentId}:fresh`,
      `v2-thread:${environmentId}:watching`,
      "v2-stuck-shelf",
      `v2-thread:${environmentId}:stale`,
    ]);
    // 0 turns the indicator off.
    expect(build(0).stuckCount).toBe(0);
  });
});
