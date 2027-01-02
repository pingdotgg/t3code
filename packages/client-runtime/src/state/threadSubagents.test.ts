import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, NodeId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Subagent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";

import {
  deriveThreadSubagentsOverview,
  excludedSubagentChildIds,
  hasAnyThreadSubagents,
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

  const agentsWithNextTask = (child: string) => {
    const projection = {
      runs: [run("run-1", "running")],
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
    return deriveThreadSubagentsOverview({ currentThreadId: parentId, projection, shells: [] })
      .totalCount;
  };

  it("counts a second delegated thread as another agent", () => {
    expect(agentsWithNextTask("writer")).toBe(2);
  });

  it("counts a follow-up in the same delegated thread as one agent", () => {
    expect(agentsWithNextTask("reviewer")).toBe(1);
  });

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
        excludedChildIds: childShellsComplete ? new Set([archivedId]) : null,
      });

    const settled = derive(true);
    expect(settled.rows.map((row) => row.childThreadId).sort()).toEqual([keptId, liveId].sort());
    expect(settled.totalCount).toBe(2);
    // A family read still pending or failed cannot prove the child is gone.
    expect(derive(false).totalCount).toBe(3);
  });

  it("lists a captain's threads on other machines while it has them, with or without a task", () => {
    const linked = (claimId: string) => ({
      claimId,
      environmentId: EnvironmentId.make("box"),
      threadId: ThreadId.make(`thread-${claimId}`),
      label: "Box",
      title: claimId,
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    });
    const task = (claimId: string) =>
      subagent({
        id: `task-${claimId}`,
        childThreadId: null,
        title: claimId,
        remoteChild: { ...linked(claimId), claimId },
      });
    const { rows } = deriveThreadSubagentsOverview({
      currentThreadId: parentId,
      projection: {
        runs: [run("run-1", "running")],
        subagents: [task("busy"), task("returned")],
        thread: {
          id: parentId,
          createdAt: at("2026-06-20T00:00:00.000Z"),
          linkedThreads: [linked("busy"), linked("idle")],
        },
      },
      shells: [],
    });
    expect(rows.map(({ active, subagent }) => [subagent?.title, active])).toEqual([
      ["busy", true],
      ["idle", false],
    ]);
    // One idle thread is enough to offer the list, and one given back is not.
    const offersList = (claim: ReturnType<typeof linked> | null, rolledBack = "returned") =>
      hasAnyThreadSubagents({
        currentThreadId: parentId,
        projection: {
          runs: [run("run-1", rolledBack === "returned" ? "completed" : "rolled_back")],
          subagents: [task(rolledBack)],
          thread: {
            id: parentId,
            createdAt: at("2026-06-20T00:00:00.000Z"),
            linkedThreads: claim === null ? [] : [claim],
          },
        },
        shells: [],
      });
    expect(offersList(linked("idle"))).toBe(true);
    expect(offersList(null)).toBe(false);
    // Nor does a rewind past its only task take the thread from the captain.
    expect(offersList(linked("idle"), "idle")).toBe(true);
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
            { index: 1, childThreadId: workflowMemberId, label: "Phase worker", state: "running" },
            { index: 2, label: "Stale worker", state: "queued" },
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
    expect(overview.totalCount).toBe(5);
    expect(overview.settledCount).toBe(4);
  });
});

describe("excludedSubagentChildIds", () => {
  it("keeps an archived child out while a replaced connection reads the family again", () => {
    const archived = subagent({ id: "archived", status: "completed" });
    const offline = subagent({ id: "offline", status: "completed" });
    const base = { presentIds: new Set<ThreadId>(), removals: new Map<ThreadId, number>() };
    const settled = excludedSubagentChildIds({
      ...base,
      subagents: [archived],
      familySettled: true,
      previous: null,
    });
    expect([...(settled ?? [])]).toEqual([archived.childThreadId]);
    // The new session's family read is pending; a child that finished offline still shows.
    const pending = excludedSubagentChildIds({
      ...base,
      subagents: [archived, offline],
      familySettled: false,
      previous: settled,
    });
    expect([...(pending ?? [])]).toEqual([archived.childThreadId]);
  });
});
