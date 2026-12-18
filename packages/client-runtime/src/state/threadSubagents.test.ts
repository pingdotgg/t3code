import { describe, expect, it } from "vite-plus/test";
import {
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  deriveThreadSubagentsOverview,
  deriveThreadSubagentsOverviewCached,
  deriveThreadTurnSubagents,
  resolveSubagentPillSegment,
  resolveSubagentStopTarget,
  resolveThreadSubagentsPillSegment,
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
    childThreadId: ThreadId.make("thread-child"),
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

  it("materializes only active and focus-turn rows when includeEarlier is false while preserving exact counts", () => {
    const runs = [run("run-1", "completed"), run("run-2", "running")];
    const subagents: OrchestrationV2Subagent[] = [];
    for (let i = 0; i < 40; i += 1) {
      subagents.push(
        subagent({
          id: `old-${i}`,
          runId: RunId.make("run-1"),
          childThreadId: ThreadId.make(`child-old-${i}`),
          status: "completed",
          startedAt: at(`2026-06-20T00:${String(i).padStart(2, "0")}:00.000Z`),
          completedAt: at(`2026-06-20T00:${String(i).padStart(2, "0")}:30.000Z`),
          updatedAt: at(`2026-06-20T00:${String(i).padStart(2, "0")}:30.000Z`),
        }),
      );
    }
    subagents.push(
      subagent({
        id: "live-1",
        runId: RunId.make("run-2"),
        childThreadId: ThreadId.make("child-live-1"),
        status: "running",
        startedAt: at("2026-06-20T01:00:00.000Z"),
        updatedAt: at("2026-06-20T01:00:05.000Z"),
      }),
      subagent({
        id: "recent-done",
        runId: RunId.make("run-2"),
        childThreadId: ThreadId.make("child-recent-done"),
        status: "completed",
        startedAt: at("2026-06-20T01:00:01.000Z"),
        completedAt: at("2026-06-20T01:00:04.000Z"),
        updatedAt: at("2026-06-20T01:00:04.000Z"),
      }),
    );

    const focused = deriveThreadSubagentsOverview({
      currentThreadId: parentId,
      projection: { runs, subagents },
      shells: [],
      includeEarlier: false,
    });
    expect(focused.primaryRows.map((row) => row.childThreadId)).toEqual([
      "child-live-1",
      "child-recent-done",
    ]);
    expect(focused.earlierRows).toEqual([]);
    expect(focused.rows).toHaveLength(2);
    expect(focused.earlierCount).toBe(40);
    expect(focused.remainingEarlierCount).toBe(40);
    expect(focused.totalCount).toBe(42);
    expect(focused.liveCount).toBe(1);
    expect(focused.settledCount).toBe(41);

    const paged = deriveThreadSubagentsOverview({
      currentThreadId: parentId,
      projection: { runs, subagents },
      shells: [],
      includeEarlier: true,
      earlierLimit: 10,
    });
    expect(paged.primaryRows).toHaveLength(2);
    expect(paged.earlierRows).toHaveLength(10);
    expect(paged.earlierCount).toBe(40);
    expect(paged.remainingEarlierCount).toBe(30);
    expect(paged.totalCount).toBe(42);
  });

  it("keeps a settled earlier-turn ancestor in primaryRows when a nested grandchild is active", () => {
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
      includeEarlier: false,
    });
    expect(overview.primaryRows.map((row) => row.childThreadId)).toEqual([
      "child-current",
      oldChildId,
      liveGrandchildId,
    ]);
    expect(overview.earlierCount).toBe(0);
  });

  it("matches statuses, counts, and workflow member descendants whether earlier history is collapsed or expanded", () => {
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

    const collapsed = deriveThreadSubagentsOverview({
      currentThreadId: parentId,
      projection: { runs, subagents },
      shells,
      includeEarlier: false,
    });
    const expanded = deriveThreadSubagentsOverview({
      currentThreadId: parentId,
      projection: { runs, subagents },
      shells,
      includeEarlier: true,
    });

    expect(collapsed.totalCount).toBe(expanded.totalCount);
    expect(collapsed.liveCount).toBe(expanded.liveCount);
    expect(collapsed.settledCount).toBe(expanded.settledCount);
    expect(collapsed.earlierCount).toBe(expanded.earlierCount);
    expect([...collapsed.statuses].sort()).toEqual([...expanded.statuses].sort());
    expect(collapsed.totalCount).toBe(4);
    expect(collapsed.settledCount).toBe(3);
  });

  it("focuses the latest started turn that actually launched agents when a newer turn had none", () => {
    const runs = [run("run-1", "completed"), run("run-2", "completed"), run("run-3", "completed")];
    const subagents = [
      subagent({
        id: "turn1-late-finish",
        runId: RunId.make("run-1"),
        childThreadId: ThreadId.make("child-turn-1"),
        status: "completed",
        startedAt: at("2026-06-20T00:00:00.000Z"),
        completedAt: at("2026-06-20T02:00:00.000Z"),
        updatedAt: at("2026-06-20T02:00:00.000Z"),
      }),
      subagent({
        id: "turn2-agent",
        runId: RunId.make("run-2"),
        childThreadId: ThreadId.make("child-turn-2"),
        status: "completed",
        startedAt: at("2026-06-20T01:00:00.000Z"),
        completedAt: at("2026-06-20T01:01:00.000Z"),
        updatedAt: at("2026-06-20T01:01:00.000Z"),
      }),
    ];

    const overview = deriveThreadSubagentsOverview({
      currentThreadId: parentId,
      projection: { runs, subagents },
      shells: [],
      includeEarlier: false,
    });
    expect(overview.primaryRows.map((row) => row.childThreadId)).toEqual(["child-turn-2"]);
    expect(overview.earlierCount).toBe(1);
  });
});

describe("resolveThreadSubagentsPillSegment", () => {
  it("keeps active and liveCount accurate on resolveSubagentPillSegment", () => {
    const liveTurn = deriveThreadTurnSubagents({
      runs: [activeRun],
      subagents: [
        subagent({ id: "a", status: "running" }),
        subagent({ id: "b", status: "completed" }),
      ],
    });
    expect(resolveSubagentPillSegment(liveTurn)).toMatchObject({
      label: "1/2",
      active: true,
      liveCount: 1,
    });

    const settledTurn = deriveThreadTurnSubagents({
      runs: [finishedRun],
      subagents: [subagent({ id: "a", status: "completed" })],
    });
    expect(resolveSubagentPillSegment(settledTurn)).toMatchObject({
      label: "1 done",
      active: false,
      liveCount: 0,
    });
  });

  it("shows active agents from overview even when turn is null or has no live agents", () => {
    const segment = resolveThreadSubagentsPillSegment({
      overview: { liveCount: 1, settledCount: 2, totalCount: 3, rows: [] },
      turn: null,
    });
    expect(segment).toEqual({
      label: "1 active agent",
      compactLabel: "1 active",
      accessibilityLabel: "1 active agent",
      active: true,
      liveCount: 1,
    });

    const settledTurn = deriveThreadTurnSubagents({
      runs: [finishedRun, run("run-2", "completed")],
      subagents: [subagent({ id: "old", status: "completed" })],
    });
    expect(resolveSubagentPillSegment(settledTurn)).toBeNull();
    expect(
      resolveThreadSubagentsPillSegment({
        overview: { liveCount: 2, settledCount: 1, totalCount: 3, rows: [] },
        turn: settledTurn,
      }),
    ).toEqual({
      label: "2 active agents",
      compactLabel: "2 active",
      accessibilityLabel: "2 active agents",
      active: true,
      liveCount: 2,
    });
  });

  it("uses runningSubagentCount as a floor and supports compact mode", () => {
    const segment = resolveThreadSubagentsPillSegment({
      overview: { liveCount: 0, settledCount: 0, totalCount: 0, rows: [] },
      turn: null,
      runningSubagentCount: 3,
      compact: true,
    });
    expect(segment).toEqual({
      label: "3 active",
      compactLabel: "3 active",
      accessibilityLabel: "3 active agents",
      active: true,
      liveCount: 3,
    });
  });

  it("delegates to resolveSubagentPillSegment when liveCount is zero", () => {
    const latestSettledTurn = deriveThreadTurnSubagents({
      runs: [finishedRun],
      subagents: [
        subagent({ id: "a", status: "completed" }),
        subagent({ id: "b", status: "failed" }),
      ],
    });
    expect(
      resolveThreadSubagentsPillSegment({
        overview: { liveCount: 0, settledCount: 2, totalCount: 2, rows: [] },
        turn: latestSettledTurn,
      }),
    ).toMatchObject({
      label: "2 done",
      active: false,
      liveCount: 0,
    });

    const staleTurn = deriveThreadTurnSubagents({
      runs: [finishedRun, run("run-2", "completed")],
      subagents: [subagent({ id: "a", status: "completed" })],
    });
    expect(
      resolveThreadSubagentsPillSegment({
        overview: { liveCount: 0, settledCount: 1, totalCount: 1, rows: [] },
        turn: staleTurn,
      }),
    ).toBeNull();
  });
});

describe("deriveThreadSubagentsOverviewCached", () => {
  const parentId = ThreadId.make("thread-1");

  it("returns the cached overview for equivalent inputs and invalidates when inputs change", () => {
    const projection = {
      runs: [finishedRun],
      subagents: [
        subagent({
          id: "a",
          childThreadId: ThreadId.make("child-a"),
          status: "completed",
        }),
      ],
    };
    const shells: ReadonlyArray<OrchestrationV2ThreadShell> = [];

    const first = deriveThreadSubagentsOverviewCached({
      currentThreadId: parentId,
      projection,
      shells,
      includeEarlier: false,
    });
    const second = deriveThreadSubagentsOverviewCached({
      currentThreadId: parentId,
      projection,
      shells,
      includeEarlier: false,
      reopenedRemoteTaskIds: new Set<NodeId>(),
    });
    expect(second).toBe(first);

    const expanded = deriveThreadSubagentsOverviewCached({
      currentThreadId: parentId,
      projection,
      shells,
      includeEarlier: true,
    });
    expect(expanded).not.toBe(first);

    const otherThread = deriveThreadSubagentsOverviewCached({
      currentThreadId: ThreadId.make("thread-other"),
      projection,
      shells,
      includeEarlier: false,
    });
    expect(otherThread).not.toBe(first);

    const nullProjection = deriveThreadSubagentsOverviewCached({
      currentThreadId: parentId,
      projection: null,
      shells,
      includeEarlier: false,
    });
    const nullProjectionRepeat = deriveThreadSubagentsOverviewCached({
      currentThreadId: parentId,
      projection: null,
      shells,
      includeEarlier: false,
    });
    expect(nullProjectionRepeat).toBe(nullProjection);
    expect(nullProjection.totalCount).toBe(0);
  });

  it("preserves workflow phase ordering and member counts across multiple phases", () => {
    const projection = {
      runs: [activeRun],
      subagents: [
        subagent({
          id: "wf-1",
          childThreadId: null,
          status: "running",
          workflow: {
            name: "Audit",
            phases: [
              { index: 0, title: "Plan" },
              { index: 1, title: "Verify" },
            ],
            agents: [
              { index: 1, label: "Plan B", state: "completed", phaseIndex: 0 },
              { index: 0, label: "Plan A", state: "completed", phaseIndex: 0 },
              { index: 2, label: "Verify A", state: "running", phaseIndex: 1 },
              { index: 3, label: "Helper", state: "queued" },
            ],
          } as never,
        }),
      ],
    };

    const overview = deriveThreadSubagentsOverviewCached({
      currentThreadId: parentId,
      projection,
      shells: [],
      includeEarlier: false,
    });
    const group = overview.primaryRows[0]?.workflowGroup;
    expect(group?.phases.map((phase) => phase.title)).toEqual(["Plan", "Verify"]);
    expect(group?.phases[0]?.members.map((member) => member.title)).toEqual(["Plan A", "Plan B"]);
    expect(group?.phases[0]?.state).toBe("done");
    expect(group?.phases[0]?.settledCount).toBe(2);
    expect(group?.phases[1]?.state).toBe("running");
    expect(group?.unphasedMembers.map((member) => member.title)).toEqual(["Helper"]);
  });
});
