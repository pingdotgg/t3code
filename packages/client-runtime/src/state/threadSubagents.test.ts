import { describe, expect, it } from "vite-plus/test";
import { NodeId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Subagent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";

import {
  deriveThreadSubagentsOverview,
  deriveThreadTurnSubagents,
  filterOwnedSubagentShells,
  hasAnyThreadSubagents,
  resolveSubagentPillSegment,
  resolveSubagentStopTarget,
} from "./threadSubagents.ts";

const at = (iso: string) => DateTime.makeUnsafe(iso);

function subagent(
  overrides: Omit<Partial<OrchestrationV2Subagent>, "id"> & { readonly id: string },
): OrchestrationV2Subagent {
  const { id, ...rest } = overrides;
  return {
    id: NodeId.make(id),
    threadId: ThreadId.make("thread-1"),
    runId: RunId.make("run-1"),
    parentNodeId: NodeId.make("node-1"),
    origin: "app_owned",
    createdBy: "agent",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerThreadId: null,
    childThreadId: ThreadId.make(`thread-child-${id}`),
    nativeTaskRef: null,
    prompt: "Do the thing",
    title: "Worker",
    model: "gpt-5.4",
    status: "running",
    result: null,
    startedAt: at("2026-06-20T00:00:00.000Z"),
    completedAt: null,
    updatedAt: at("2026-06-20T00:00:01.000Z"),
    ...rest,
  };
}

const run = (
  id: string,
  status: "queued" | "running" | "completed" | "cancelled" | "rolled_back",
  overrides: { readonly ordinal?: number; readonly started?: boolean } = {},
) =>
  ({
    id: RunId.make(id),
    status,
    ordinal: overrides.ordinal ?? Number(id.slice("run-".length)),
    startedAt: overrides.started === false ? null : at("2026-06-20T00:00:00.000Z"),
  }) as never;
const activeRun = run("run-1", "running");
const finishedRun = run("run-1", "completed");

describe("deriveThreadTurnSubagents", () => {
  it.each(["running"] as const)("keeps finished workflows after a later %s turn", (status) => {
    const workflow = subagent({
      id: "workflow",
      status: "completed",
      workflow: { phases: [], agents: [] },
    });
    const turn = deriveThreadTurnSubagents({
      runs: [finishedRun, run("run-2", status)],
      subagents: [
        workflow,
        subagent({ id: "old", status: "completed" }),
        subagent({
          id: "recent",
          runId: RunId.make("run-2"),
          status,
          updatedAt: at("2026-06-20T00:00:09.000Z"),
        }),
      ],
    });

    expect(turn?.subagents.map((entry) => entry.id)).toEqual(["recent", "workflow"]);
    expect(resolveSubagentPillSegment(turn)).not.toBeNull();
  });

  it("scopes the roster to the active run and orders it by start time", () => {
    const turn = deriveThreadTurnSubagents({
      runs: [run("run-0", "completed"), activeRun],
      subagents: [
        subagent({ id: "b", startedAt: at("2026-06-20T00:00:05.000Z") }),
        subagent({ id: "old", runId: RunId.make("run-0"), status: "completed" }),
        subagent({ id: "a", startedAt: at("2026-06-20T00:00:02.000Z") }),
      ],
    });

    expect(turn?.runId).toBe("run-1");
    expect(turn?.subagents.map((entry) => entry.id)).toEqual(["a", "b"]);
    expect(turn?.turnActive).toBe(true);
  });

  it("lists every live agent from earlier turns once no turn is running", () => {
    const turn = deriveThreadTurnSubagents({
      runs: ["run-103", "run-105", "run-107", "run-109"].map((id) => run(id, "completed")),
      subagents: [
        subagent({
          id: "settled-103",
          runId: RunId.make("run-103"),
          status: "completed",
          startedAt: at("2026-06-20T00:00:00.000Z"),
          updatedAt: at("2026-06-20T00:00:04.000Z"),
        }),
        subagent({
          id: "bg-103",
          runId: RunId.make("run-103"),
          startedAt: at("2026-06-20T00:00:01.000Z"),
          updatedAt: at("2026-06-20T00:00:05.000Z"),
        }),
        subagent({
          id: "bg-105",
          runId: RunId.make("run-105"),
          startedAt: at("2026-06-20T00:00:02.000Z"),
          updatedAt: at("2026-06-20T00:00:06.000Z"),
        }),
        subagent({
          id: "bg-107",
          runId: RunId.make("run-107"),
          startedAt: at("2026-06-20T00:00:03.000Z"),
          updatedAt: at("2026-06-20T00:00:07.000Z"),
        }),
      ],
    });

    expect(turn?.subagents.map((entry) => entry.id)).toEqual(["bg-103", "bg-105", "bg-107"]);
    expect(resolveSubagentPillSegment(turn)?.label).toBe("3/3");
  });

  it("keeps the active turn's roster and adds a live agent from an earlier turn", () => {
    const turn = deriveThreadTurnSubagents({
      runs: [run("run-0", "completed"), activeRun],
      subagents: [
        subagent({ id: "background", runId: RunId.make("run-0") }),
        subagent({ id: "earlier-done", runId: RunId.make("run-0"), status: "completed" }),
        subagent({ id: "working", startedAt: at("2026-06-20T00:00:05.000Z") }),
        subagent({
          id: "done",
          status: "completed",
          startedAt: at("2026-06-20T00:00:06.000Z"),
        }),
      ],
    });

    expect(turn?.runId).toBe("run-1");
    expect(turn?.turnActive).toBe(true);
    expect(turn?.subagents.map((entry) => entry.id)).toEqual(["background", "working", "done"]);
    expect(resolveSubagentPillSegment(turn)?.label).toBe("2/3");
  });

  it("lists a workflow coordinator's members, which carry no run", () => {
    const turn = deriveThreadTurnSubagents({
      runs: [],
      subagents: [
        subagent({ id: "member-0", runId: null, startedAt: at("2026-06-20T00:00:01.000Z") }),
        subagent({
          id: "member-1",
          runId: null,
          status: "completed",
          startedAt: at("2026-06-20T00:00:02.000Z"),
        }),
      ],
    });

    expect(turn?.subagents.map((entry) => entry.id)).toEqual(["member-0", "member-1"]);
    expect(resolveSubagentPillSegment(turn)?.label).toBe("1/2");
  });

  const pillWithNextTask = (child: string) => {
    const projection = {
      runs: [activeRun],
      subagents: [
        subagent({
          id: "original",
          childThreadId: ThreadId.make("reviewer"),
          status: "completed",
          result: "Review complete",
          completedAt: at("2026-06-20T00:00:01.000Z"),
        }),
        subagent({
          id: "next",
          childThreadId: ThreadId.make(child),
          startedAt: at("2026-06-20T00:00:02.000Z"),
          updatedAt: at("2026-06-20T00:00:02.000Z"),
        }),
      ],
    };
    return resolveSubagentPillSegment(deriveThreadTurnSubagents(projection))?.label;
  };

  it("counts a second delegated thread as another agent", () => {
    expect(pillWithNextTask("writer")).toBe("1/2");
  });

  it("counts a follow-up in the same delegated thread as one agent", () => {
    expect(pillWithNextTask("reviewer")).toBe("1/1");
  });

  it("keeps the finished agents reachable while their turn is the latest", () => {
    const turn = deriveThreadTurnSubagents({
      runs: [finishedRun],
      subagents: [
        subagent({ id: "a", status: "completed" }),
        subagent({ id: "b", status: "failed" }),
      ],
    });

    expect(resolveSubagentPillSegment(turn)?.label).toBe("2 done");
  });

  it("drops finished agents from the pill once a later turn ran without any", () => {
    const turn = deriveThreadTurnSubagents({
      runs: [finishedRun, run("run-2", "completed")],
      subagents: [subagent({ id: "a", status: "completed" })],
    });

    expect(resolveSubagentPillSegment(turn)).toBeNull();
  });

  it("keeps the latest turn's agents when an earlier turn's background agent finishes later", () => {
    const turn = deriveThreadTurnSubagents({
      runs: [finishedRun, run("run-2", "completed")],
      subagents: [
        subagent({ id: "late", status: "completed", updatedAt: at("2026-06-20T00:00:09.000Z") }),
        subagent({
          id: "latest",
          runId: RunId.make("run-2"),
          status: "completed",
          updatedAt: at("2026-06-20T00:00:05.000Z"),
        }),
      ],
    });

    expect(turn?.subagents.map((entry) => entry.id)).toEqual(["latest"]);
    expect(resolveSubagentPillSegment(turn)?.label).toBe("1 done");
  });

  it("counts only agents the Agents sheet lists once the latest turn's child is archived", () => {
    const parentId = ThreadId.make("thread-1");
    const keptId = ThreadId.make("child-kept");
    const archivedId = ThreadId.make("child-archived");
    const projection = {
      runs: [finishedRun, run("run-2", "completed")],
      subagents: [
        subagent({ id: "kept", childThreadId: keptId, status: "completed" }),
        subagent({
          id: "archived",
          runId: RunId.make("run-2"),
          childThreadId: archivedId,
          status: "completed",
          updatedAt: at("2026-06-20T00:00:05.000Z"),
        }),
      ],
    };
    // Archiving removes the run-2 child's shell from the settled family read.
    const shells = [
      {
        id: keptId,
        status: "idle",
        activityRunStatus: null,
        lineage: {
          rootThreadId: parentId,
          parentThreadId: parentId,
          relationshipToParent: "subagent",
        },
        updatedAt: at("2026-06-20T00:00:10.000Z"),
        createdAt: at("2026-06-20T00:00:00.000Z"),
      },
    ] as unknown as ReadonlyArray<OrchestrationV2ThreadShell>;
    const family = { currentThreadId: parentId, projection, shells, childShellsComplete: true };

    const sheetChildIds = deriveThreadSubagentsOverview(family).rows.map(
      (row) => row.childThreadId,
    );
    expect(sheetChildIds).toEqual([keptId]);

    // The mobile composer pill: gated by hasAnyThreadSubagents, counted from the turn.
    const turn = deriveThreadTurnSubagents(projection, family);
    const pill = hasAnyThreadSubagents(family) ? resolveSubagentPillSegment(turn) : null;
    const pillChildIds = pill === null ? [] : (turn?.subagents ?? []).map((s) => s.childThreadId);
    expect(pillChildIds.filter((id) => !sheetChildIds.includes(id))).toEqual([]);
  });
});

const stopAgent = {
  id: NodeId.make("agent"),
  threadId: ThreadId.make("parent"),
  childThreadId: ThreadId.make("child"),
  status: "running" as const,
  origin: "app_owned" as const,
  driver: ProviderDriverKind.make("codex"),
  runId: RunId.make("run"),
  nativeTaskRef: null,
};

describe("resolveSubagentStopTarget", () => {
  it.each(["pending", "running", "waiting"] as const)(
    "stops the parent task and child of an app-owned %s agent",
    (status) => {
      expect(resolveSubagentStopTarget({ ...stopAgent, status })).toEqual({
        kind: "subagent",
        input: { threadId: stopAgent.threadId, subagentId: stopAgent.id },
      });
      expect(resolveSubagentStopTarget({ ...stopAgent, status, childThreadId: null })).toBeNull();
    },
  );

  it.each(["idle", "completed", "failed", "cancelled", "interrupted"] as const)(
    "offers no Stop for a %s agent",
    (status) => {
      expect(resolveSubagentStopTarget({ ...stopAgent, status })).toBeNull();
    },
  );

  const native = {
    ...stopAgent,
    origin: "provider_native" as const,
    driver: ProviderDriverKind.make("claudeAgent"),
    childThreadId: null,
    nativeTaskRef: {
      driver: ProviderDriverKind.make("claudeAgent"),
      strength: "strong" as const,
      nativeId: "native-task",
    },
  };

  it("targets a supported native task without interrupting its parent run", () => {
    expect(resolveSubagentStopTarget(native)).toEqual({
      kind: "subagent",
      input: { threadId: native.threadId, subagentId: native.id },
    });
  });

  it("hides native Stop when the task cannot be identified or stopped", () => {
    expect(resolveSubagentStopTarget({ ...native, nativeTaskRef: null })).toBeNull();
    expect(
      resolveSubagentStopTarget({
        ...native,
        nativeTaskRef: { ...native.nativeTaskRef, strength: "weak" },
      }),
    ).toBeNull();
    expect(
      resolveSubagentStopTarget({
        ...native,
        nativeTaskRef: { ...native.nativeTaskRef, nativeId: null },
      }),
    ).toBeNull();
    expect(resolveSubagentStopTarget({ ...native, runId: null })).toBeNull();
    expect(resolveSubagentStopTarget({ ...native, status: "completed" })).toBeNull();
    expect(
      resolveSubagentStopTarget({ ...native, driver: ProviderDriverKind.make("codex") }),
    ).toBeNull();
  });

  it("stops the whole workflow through its own command", () => {
    const workflow = { name: "Review", phases: [], agents: [] };
    expect(resolveSubagentStopTarget({ ...native, workflow })).toEqual({
      kind: "workflow",
      input: { threadId: native.threadId, subagentId: native.id },
    });
    expect(resolveSubagentStopTarget({ ...native, workflow, status: "waiting" })).toBeNull();
    expect(resolveSubagentStopTarget({ ...stopAgent, workflow })).toBeNull();
    expect(resolveSubagentStopTarget({ ...native, workflow, nativeTaskRef: null })).toBeNull();
    expect(
      resolveSubagentStopTarget({
        ...native,
        workflow,
        nativeTaskRef: { ...native.nativeTaskRef, nativeId: "" },
      }),
    ).toBeNull();
  });
});

describe("deriveThreadSubagentsOverview", () => {
  const parentId = ThreadId.make("thread-1");

  it("leaves out a settled delegated child that a settled family read no longer has", () => {
    const archivedId = ThreadId.make("child-archived");
    const keptId = ThreadId.make("child-kept");
    const liveId = ThreadId.make("child-live");
    const runs = [run("run-1", "running")];
    const subagents = [
      subagent({ id: "archived", childThreadId: archivedId, status: "completed" }),
      subagent({ id: "kept", childThreadId: keptId, status: "completed" }),
      subagent({ id: "live", childThreadId: liveId, status: "running" }),
    ];
    // Archiving removes the child's shell; the parent keeps its subagent record.
    const shells = [
      {
        id: keptId,
        status: "idle",
        activityRunStatus: null,
        lineage: {
          rootThreadId: parentId,
          parentThreadId: parentId,
          relationshipToParent: "subagent",
        },
        updatedAt: at("2026-06-20T00:00:10.000Z"),
        createdAt: at("2026-06-20T00:00:00.000Z"),
      },
    ] as unknown as ReadonlyArray<OrchestrationV2ThreadShell>;
    const derive = (childShellsComplete: boolean) =>
      deriveThreadSubagentsOverview({
        currentThreadId: parentId,
        projection: { runs, subagents },
        shells,
        childShellsComplete,
      });

    const settled = derive(true);
    expect(settled.rows.map((row) => row.childThreadId).sort()).toEqual([keptId, liveId].sort());
    expect(settled.totalCount).toBe(2);
    // A family read still pending or failed cannot prove the child is gone.
    expect(derive(false).totalCount).toBe(3);
  });

  it("keeps an active grandchild under its settled parent", () => {
    const oldChildId = ThreadId.make("child-old");
    const liveGrandchildId = ThreadId.make("grandchild-live");
    const runs = [run("run-1", "completed"), run("run-2", "running")];
    const subagents = [
      subagent({
        id: "old-parent",
        runId: RunId.make("run-1"),
        childThreadId: oldChildId,
        status: "completed",
      }),
      subagent({
        id: "current-worker",
        runId: RunId.make("run-2"),
        childThreadId: ThreadId.make("child-current"),
        status: "running",
        startedAt: at("2026-06-20T01:00:00.000Z"),
        updatedAt: at("2026-06-20T01:00:05.000Z"),
      }),
    ];
    const shells = [
      {
        id: oldChildId,
        status: "idle",
        activityRunStatus: null,
        lineage: {
          rootThreadId: parentId,
          parentThreadId: parentId,
          relationshipToParent: "subagent",
        },
        updatedAt: at("2026-06-20T00:00:10.000Z"),
        createdAt: at("2026-06-20T00:00:00.000Z"),
      },
      {
        id: liveGrandchildId,
        status: "running",
        activityRunStatus: "running",
        lineage: {
          rootThreadId: parentId,
          parentThreadId: oldChildId,
          relationshipToParent: "subagent",
        },
        updatedAt: at("2026-06-20T01:00:10.000Z"),
        createdAt: at("2026-06-20T01:00:00.000Z"),
      },
    ] as unknown as ReadonlyArray<OrchestrationV2ThreadShell>;

    const overview = deriveThreadSubagentsOverview({
      currentThreadId: parentId,
      projection: { runs, subagents },
      shells,
    });
    expect(overview.rows.map((row) => row.childThreadId)).toEqual([
      "child-current",
      oldChildId,
      liveGrandchildId,
    ]);
  });

  it("counts workflow member descendants alongside agents from earlier turns", () => {
    const staleChildId = ThreadId.make("child-stale-failed");
    const workflowMemberId = ThreadId.make("wf-member-1");
    const workflowDescendantId = ThreadId.make("wf-member-descendant");
    const runs = [run("run-1", "completed"), run("run-2", "running")];
    const subagents = [
      subagent({
        id: "old-stale-failed",
        runId: RunId.make("run-1"),
        childThreadId: staleChildId,
        status: "failed",
        startedAt: at("2026-06-20T00:00:00.000Z"),
        completedAt: at("2026-06-20T00:00:05.000Z"),
        updatedAt: at("2026-06-20T00:00:05.000Z"),
      }),
      subagent({
        id: "old-workflow",
        runId: RunId.make("run-1"),
        childThreadId: null,
        status: "completed",
        workflow: {
          phases: [],
          agents: [
            {
              id: "member-1",
              childThreadId: workflowMemberId,
              title: "Phase worker",
              status: "completed",
            } as never,
          ],
        },
        startedAt: at("2026-06-20T00:01:00.000Z"),
        completedAt: at("2026-06-20T00:01:10.000Z"),
        updatedAt: at("2026-06-20T00:01:10.000Z"),
      }),
      subagent({
        id: "current-worker",
        runId: RunId.make("run-2"),
        childThreadId: ThreadId.make("child-current"),
        status: "running",
        startedAt: at("2026-06-20T01:00:00.000Z"),
        updatedAt: at("2026-06-20T01:00:05.000Z"),
      }),
    ];
    const shells = [
      {
        id: staleChildId,
        status: "idle",
        activityRunStatus: "completed",
        lineage: {
          rootThreadId: parentId,
          parentThreadId: parentId,
          relationshipToParent: "subagent",
        },
        updatedAt: at("2026-06-20T00:00:20.000Z"),
        createdAt: at("2026-06-20T00:00:00.000Z"),
      },
      {
        id: workflowDescendantId,
        status: "idle",
        activityRunStatus: "completed",
        lineage: {
          rootThreadId: parentId,
          parentThreadId: workflowMemberId,
          relationshipToParent: "subagent",
        },
        updatedAt: at("2026-06-20T00:01:08.000Z"),
        createdAt: at("2026-06-20T00:01:02.000Z"),
      },
    ] as unknown as ReadonlyArray<OrchestrationV2ThreadShell>;

    const overview = deriveThreadSubagentsOverview({
      currentThreadId: parentId,
      projection: { runs, subagents },
      shells,
    });
    expect(overview.totalCount).toBe(4);
    expect(overview.settledCount).toBe(3);
  });

  it("keeps fork-owned follow-up subagents visible on the fork without corrupting the original parent's settled row", () => {
    const originalParentId = ThreadId.make("thread-parent");
    const forkId = ThreadId.make("thread-fork");
    const unusedForkId = ThreadId.make("thread-unused-fork");
    const childId = ThreadId.make("thread-child");
    const nestedChildId = ThreadId.make("thread-nested");

    const parentTask = subagent({
      id: "task-parent",
      threadId: originalParentId,
      runId: RunId.make("run-1"),
      childThreadId: childId,
      status: "completed",
      result: "ORIGINAL_RESULT",
      startedAt: at("2026-06-20T00:00:00.000Z"),
      completedAt: at("2026-06-20T00:00:10.000Z"),
      updatedAt: at("2026-06-20T00:00:10.000Z"),
    });
    const forkTaskRunning = subagent({
      id: "task-fork",
      threadId: forkId,
      runId: RunId.make("run-2"),
      childThreadId: childId,
      status: "running",
      result: null,
      startedAt: at("2026-06-20T00:01:00.000Z"),
      completedAt: null,
      updatedAt: at("2026-06-20T00:01:01.000Z"),
    });
    const activeForkShell = {
      id: childId,
      status: "running",
      activityRunStatus: "running",
      activityRunStartedAt: at("2026-06-20T00:01:00.000Z"),
      latestRunRequestedAt: at("2026-06-20T00:01:00.000Z"),
      latestRunStartedAt: at("2026-06-20T00:01:00.000Z"),
      latestRunCompletedAt: null,
      taskOwnerThreadId: forkId,
      lineage: {
        rootThreadId: originalParentId,
        parentThreadId: originalParentId,
        relationshipToParent: "subagent",
      },
      updatedAt: at("2026-06-20T00:01:05.000Z"),
      createdAt: at("2026-06-20T00:00:00.000Z"),
    } as unknown as OrchestrationV2ThreadShell;
    const nestedRunningShell = {
      id: nestedChildId,
      status: "running",
      activityRunStatus: "running",
      activityRunStartedAt: at("2026-06-20T00:01:02.000Z"),
      lineage: {
        rootThreadId: originalParentId,
        parentThreadId: childId,
        relationshipToParent: "subagent",
      },
      updatedAt: at("2026-06-20T00:01:05.000Z"),
      createdAt: at("2026-06-20T00:01:02.000Z"),
    } as unknown as OrchestrationV2ThreadShell;

    // While the child runs the fork's follow-up, the parent's settled row stays settled and inactive.
    const parentOverview = deriveThreadSubagentsOverview({
      currentThreadId: originalParentId,
      projection: { runs: [run("run-1", "completed")], subagents: [parentTask] },
      shells: [activeForkShell, nestedRunningShell],
      childShellsComplete: true,
    });
    expect(parentOverview.liveCount).toBe(0);
    expect(parentOverview.rows).toHaveLength(1);
    expect(parentOverview.rows[0]?.status).toBe("completed");
    expect(parentOverview.rows[0]?.active).toBe(false);
    expect(parentOverview.rows[0]?.subagent?.result).toBe("ORIGINAL_RESULT");
    expect(parentOverview.rows[0]?.completedAt).toEqual(at("2026-06-20T00:00:10.000Z"));
    expect(
      filterOwnedSubagentShells([activeForkShell, nestedRunningShell], originalParentId),
    ).toEqual([]);

    // The fork sees the live child and its nested descendant.
    const forkOverviewRunning = deriveThreadSubagentsOverview({
      currentThreadId: forkId,
      projection: { runs: [run("run-2", "completed")], subagents: [forkTaskRunning] },
      shells: [activeForkShell, nestedRunningShell],
      childShellsComplete: true,
    });
    expect(forkOverviewRunning.liveCount).toBe(2);
    expect(forkOverviewRunning.rows.map((row) => row.childThreadId)).toEqual([
      childId,
      nestedChildId,
    ]);
    expect(forkOverviewRunning.rows[0]?.childShell?.id).toBe(childId);
    expect(
      filterOwnedSubagentShells([activeForkShell, nestedRunningShell], forkId).map((s) => s.id),
    ).toEqual([childId, nestedChildId]);

    // After the fork's follow-up settles (and even if the original parent later reuses the child),
    // the fork keeps seeing the settled child instead of dropping it as gone, and stays settled.
    const forkTaskSettled = {
      ...forkTaskRunning,
      status: "completed" as const,
      result: "FORK_RESULT",
      completedAt: at("2026-06-20T00:01:20.000Z"),
      updatedAt: at("2026-06-20T00:01:20.000Z"),
    };
    const parentReusedShell = {
      ...activeForkShell,
      taskOwnerThreadId: undefined,
      latestRunRequestedAt: at("2026-06-20T00:02:00.000Z"),
      latestRunStartedAt: at("2026-06-20T00:02:00.000Z"),
      updatedAt: at("2026-06-20T00:02:05.000Z"),
    } as unknown as OrchestrationV2ThreadShell;
    expect(
      hasAnyThreadSubagents({
        currentThreadId: forkId,
        projection: { runs: [run("run-2", "completed")], subagents: [forkTaskSettled] },
        shells: [parentReusedShell],
        childShellsComplete: true,
      }),
    ).toBe(true);
    const forkOverviewSettled = deriveThreadSubagentsOverview({
      currentThreadId: forkId,
      projection: { runs: [run("run-2", "completed")], subagents: [forkTaskSettled] },
      shells: [parentReusedShell],
      childShellsComplete: true,
    });
    expect(forkOverviewSettled.liveCount).toBe(0);
    expect(forkOverviewSettled.rows).toHaveLength(1);
    expect(forkOverviewSettled.rows[0]?.status).toBe("completed");
    expect(forkOverviewSettled.rows[0]?.subagent?.result).toBe("FORK_RESULT");

    // The child runs the parent's follow-up while the fork's grandchild still works: the
    // grandchild stays with the fork that started it.
    const parentRunningShell = {
      ...parentReusedShell,
      status: "running",
      activityRunStatus: "running",
    } as unknown as OrchestrationV2ThreadShell;
    const forkNestedShell = {
      ...nestedRunningShell,
      parentTaskOwnerThreadId: forkId,
    } as unknown as OrchestrationV2ThreadShell;
    const switchedShells = [parentRunningShell, forkNestedShell];
    const rowIds = (currentThreadId: ThreadId, subagents: ReadonlyArray<typeof parentTask>) =>
      deriveThreadSubagentsOverview({
        currentThreadId,
        projection: { runs: [], subagents: [...subagents] },
        shells: switchedShells,
        childShellsComplete: true,
      }).rows.map((row) => row.childThreadId);
    expect(rowIds(forkId, [forkTaskRunning])).toContain(nestedChildId);
    expect(rowIds(originalParentId, [parentTask])).not.toContain(nestedChildId);
    expect(filterOwnedSubagentShells(switchedShells, forkId).map((s) => s.id)).toEqual([
      nestedChildId,
    ]);
    expect(filterOwnedSubagentShells(switchedShells, originalParentId).map((s) => s.id)).toEqual([
      childId,
    ]);

    // Collapsed and expanded history counts agree when a deep descendant belongs to another owner.
    const foreignGreatGrandchild = {
      ...nestedRunningShell,
      id: ThreadId.make("thread-great-grandchild"),
      status: "completed",
      activityRunStatus: null,
      parentTaskOwnerThreadId: unusedForkId,
      lineage: {
        parentThreadId: nestedChildId,
        relationshipToParent: "subagent",
        rootThreadId: originalParentId,
      },
    } as unknown as OrchestrationV2ThreadShell;
    const settledNestedForFork = {
      ...forkNestedShell,
      status: "completed",
      activityRunStatus: null,
    } as unknown as OrchestrationV2ThreadShell;
    const deepShells = [parentReusedShell, settledNestedForFork, foreignGreatGrandchild];
    const collapsedDeep = deriveThreadSubagentsOverview({
      currentThreadId: forkId,
      projection: { runs: [], subagents: [forkTaskSettled] },
      shells: deepShells,
      childShellsComplete: true,
      focusedSettledLimit: 0,
      includeEarlier: false,
    });
    const expandedDeep = deriveThreadSubagentsOverview({
      currentThreadId: forkId,
      projection: { runs: [], subagents: [forkTaskSettled] },
      shells: deepShells,
      childShellsComplete: true,
      focusedSettledLimit: 0,
      includeEarlier: true,
    });
    expect(collapsedDeep.totalCount).toBe(2);
    expect(expandedDeep.totalCount).toBe(2);
    expect(collapsedDeep.earlierCount).toBe(expandedDeep.earlierCount);

    // An unused fork in the same family must not claim ancestor subagent shells.
    expect(
      hasAnyThreadSubagents({
        currentThreadId: unusedForkId,
        projection: { runs: [], subagents: [] },
        shells: [parentReusedShell],
        childShellsComplete: true,
      }),
    ).toBe(false);
    expect(
      deriveThreadSubagentsOverview({
        currentThreadId: unusedForkId,
        projection: { runs: [], subagents: [] },
        shells: [parentReusedShell],
        childShellsComplete: true,
      }).rows,
    ).toEqual([]);
  });
});
