import { describe, expect, it } from "@effect/vitest";
import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import type { EnvironmentCatalogState } from "@t3tools/client-runtime/state/connections";
import type { EnvironmentShellState } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationProjectShell,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import type { RelayAgentActivitySnapshotResponse } from "@t3tools/contracts/relay";
import { vi } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { makeRawThreadShell } from "../../test-fixtures";
import { Atom } from "effect/reactivity";
import { AtomRegistry } from "effect/reactivity";

import type { AgentActivityRowProps } from "../../widgets/AgentActivity";
import {
  createLiveWidgetActivitiesAtom,
  reconcileWidgetActivity,
  retainUnconfirmedWidgetActivities,
} from "./liveWidgetActivity";

const ENVIRONMENT = EnvironmentId.make("local");
const REMOTE = EnvironmentId.make("remote");
const NOW = "2026-09-05T12:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const project: OrchestrationProjectShell = {
  id: ProjectId.make("project"),
  title: "Project",
  workspaceRoot: "/synthetic/project",
  defaultModelSelection: null,
  scripts: [],
  createdAt: NOW,
  updatedAt: NOW,
};

function thread(overrides: Partial<OrchestrationV2ThreadShell> = {}): OrchestrationV2ThreadShell {
  return makeRawThreadShell({
    id: ThreadId.make("thread"),
    projectId: project.id,
    title: "Task",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test-model" },
    createdAt: DateTime.makeUnsafe(NOW),
    updatedAt: DateTime.makeUnsafe(NOW),
    ...overrides,
  });
}

function shell(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  status: EnvironmentShellState["status"] = "live",
): EnvironmentShellState {
  return {
    status,
    generation: 0,
    removedAt: new Map(),
    error: Option.none(),
    snapshot: Option.some({
      projects: [project],
      threads,
      archivedThreads: [],
      snapshotSequence: 1,
      schemaVersion: 1,
    }),
  };
}

function harness(initial: EnvironmentShellState, now = () => NOW_MS) {
  const registry = AtomRegistry.make();
  const shellAtoms = Atom.family((_id: EnvironmentId) => Atom.make(initial));
  const catalog = Atom.make<EnvironmentCatalogState>({
    isReady: true,
    entries: new Map([
      [
        ENVIRONMENT,
        {
          target: new PrimaryConnectionTarget({
            environmentId: ENVIRONMENT,
            label: "Local",
            httpBaseUrl: "https://local.example.test",
            wsBaseUrl: "wss://local.example.test/ws",
          }),
          profile: Option.none(),
          enabled: true,
        },
      ],
    ]),
  });
  const atom = createLiveWidgetActivitiesAtom({
    catalogValueAtom: catalog,
    shellStateValueAtom: shellAtoms,
    now,
  });
  return { registry, atom, catalog, shellAtoms };
}

function row(
  environmentId = REMOTE,
  threadId = ThreadId.make("remote-thread"),
  phase: AgentActivityRowProps["phase"] = "running",
) {
  return {
    environmentId,
    threadId,
    projectTitle: "Project",
    threadTitle: "Task",
    modelTitle: "test-model",
    phase,
    status: phase === "completed" ? "Done" : "Working",
    updatedAt: NOW,
    deepLink: `/threads/${environmentId}/${threadId}`,
  };
}

function snapshot(
  activities: NonNullable<RelayAgentActivitySnapshotResponse["aggregate"]>["activities"],
  activeCount = activities.filter(
    (value) => value.phase !== "completed" && value.phase !== "failed",
  ).length,
): RelayAgentActivitySnapshotResponse {
  return {
    aggregate: {
      title: "T3 Code",
      subtitle: "Agent work in progress",
      activeCount,
      updatedAt: NOW,
      activities,
    },
  };
}

describe("live widget activity", () => {
  it("retains completed rows until settlement rather than timing them out", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
    const h = harness(shell([thread({ status: "completed" })]), Date.now);
    const stop = h.registry.mount(h.atom);
    try {
      expect(
        h.registry
          .get(h.atom)
          .get(ENVIRONMENT)
          ?.map((row) => row.phase),
      ).toEqual(["completed"]);
      await vi.advanceTimersByTimeAsync(16 * 60_000);
      expect(
        h.registry
          .get(h.atom)
          .get(ENVIRONMENT)
          ?.map((row) => row.phase),
      ).toEqual(["completed"]);
      h.registry.set(
        h.shellAtoms(ENVIRONMENT),
        shell([thread({ status: "completed", settledOverride: "settled" })]),
      );
      expect(h.registry.get(h.atom).get(ENVIRONMENT)).toEqual([]);
    } finally {
      stop();
      h.registry.dispose();
      vi.useRealTimers();
    }
  });

  it("observes local starts, completion, and deletion without a relay refresh", () => {
    const h = harness(shell([]));
    const seen: string[][] = [];
    const stop = h.registry.subscribe(
      h.atom,
      (live) => {
        seen.push((live.get(ENVIRONMENT) ?? []).map((value) => value.phase));
      },
      { immediate: true },
    );
    try {
      h.registry.set(h.shellAtoms(ENVIRONMENT), shell([thread({ status: "starting" })]));
      h.registry.set(h.shellAtoms(ENVIRONMENT), shell([thread({ status: "running" })]));
      h.registry.set(h.shellAtoms(ENVIRONMENT), shell([thread({ status: "completed" })]));
      h.registry.set(h.shellAtoms(ENVIRONMENT), shell([]));
      expect(seen).toEqual([[], ["starting"], ["running"], ["completed"], []]);
      expect(h.registry.get(h.atom).has(ENVIRONMENT)).toBe(true);
    } finally {
      stop();
      h.registry.dispose();
    }
  });

  it.each(["cached", "synchronizing", "empty"] as const)(
    "does not claim authority from %s shells",
    (status) => {
      const h = harness(shell([thread({ status: "running" })], status));
      try {
        expect(h.registry.get(h.atom).has(ENVIRONMENT)).toBe(false);
        h.registry.set(h.shellAtoms(ENVIRONMENT), shell([]));
        expect(h.registry.get(h.atom).get(ENVIRONMENT)).toEqual([]);
        h.registry.set(h.shellAtoms(ENVIRONMENT), shell([thread({ status: "running" })], status));
        expect(h.registry.get(h.atom).has(ENVIRONMENT)).toBe(false);
      } finally {
        h.registry.dispose();
      }
    },
  );

  it("drops ownership when the environment is removed", () => {
    const h = harness(shell([thread({ status: "running" })]));
    try {
      expect(h.registry.get(h.atom).size).toBe(1);
      h.registry.set(h.catalog, { isReady: true, entries: new Map() });
      expect(h.registry.get(h.atom).size).toBe(0);
    } finally {
      h.registry.dispose();
    }
  });

  it("drops ownership when the environment is switched off", () => {
    const h = harness(shell([thread({ status: "running" })]));
    try {
      const catalog = h.registry.get(h.catalog);
      const entry = catalog.entries.get(ENVIRONMENT);
      if (!entry) throw new Error("missing catalog entry");
      h.registry.set(h.catalog, {
        ...catalog,
        entries: new Map([[ENVIRONMENT, { ...entry, enabled: false }]]),
      });
      expect(h.registry.get(h.atom).size).toBe(0);
    } finally {
      h.registry.dispose();
    }
  });

  it("keeps attention, failures, and older unsettled work but excludes orphan threads", () => {
    const h = harness(
      shell([
        thread({
          id: ThreadId.make("approval"),
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("approval"),
            kind: "command",
            createdAt: DateTime.makeUnsafe(NOW),
          },
        }),
        thread({
          id: ThreadId.make("input"),
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("input"),
            kind: "user_input",
            createdAt: DateTime.makeUnsafe(NOW),
          },
        }),
        thread({ id: ThreadId.make("failure"), status: "failed" }),
        thread({
          id: ThreadId.make("old"),
          status: "completed",
          updatedAt: DateTime.makeUnsafe("2026-09-05T11:00:00.000Z"),
        }),
        thread({
          id: ThreadId.make("parent"),
          status: "completed",
          settledOverride: "settled",
          snoozedAt: DateTime.makeUnsafe(NOW),
          snoozedUntil: DateTime.makeUnsafe(NOW_MS + 60_000),
        }),
        thread({
          id: ThreadId.make("child"),
          creationSource: "mcp",
          activityRunStatus: "running",
          lineage: {
            rootThreadId: ThreadId.make("parent"),
            parentThreadId: ThreadId.make("parent"),
            relationshipToParent: "subagent",
          },
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("child-approval"),
            kind: "command",
            createdAt: DateTime.makeUnsafe(NOW),
          },
        }),
        thread({
          id: ThreadId.make("orphan"),
          projectId: ProjectId.make("missing"),
          status: "running",
        }),
      ]),
    );
    try {
      expect(
        h.registry
          .get(h.atom)
          .get(ENVIRONMENT)
          ?.map((value) => value.status),
      ).toEqual(["Approval", "Input", "Failed", "Done", "Approval"]);
      const current = h.registry.get(h.shellAtoms(ENVIRONMENT));
      if (Option.isNone(current.snapshot)) throw new Error("missing snapshot");
      h.registry.set(
        h.shellAtoms(ENVIRONMENT),
        shell(
          current.snapshot.value.threads.map((value) =>
            value.id === ThreadId.make("child")
              ? {
                  ...value,
                  pendingRuntimeRequest: {
                    id: RuntimeRequestId.make("child-input"),
                    kind: "user_input",
                    userOnly: true,
                    createdAt: DateTime.makeUnsafe(NOW),
                  },
                }
              : value,
          ),
        ),
      );
      expect(h.registry.get(h.atom).get(ENVIRONMENT)?.at(-1)?.status).toBe("Input");
      h.registry.set(
        h.shellAtoms(ENVIRONMENT),
        shell(
          current.snapshot.value.threads.map((value) =>
            value.id === ThreadId.make("child") ? { ...value, pendingRuntimeRequest: null } : value,
          ),
        ),
      );
      expect(
        h.registry
          .get(h.atom)
          .get(ENVIRONMENT)
          ?.map((value) => value.status),
      ).toEqual(["Approval", "Input", "Failed", "Done"]);
    } finally {
      h.registry.dispose();
    }
  });

  it("shows a parent as needing input when its child waits on a background task", () => {
    const h = harness(
      shell([
        thread({ id: ThreadId.make("parent"), status: "completed" }),
        thread({
          id: ThreadId.make("child"),
          creationSource: "mcp",
          activityRunStatus: "running",
          lineage: {
            rootThreadId: ThreadId.make("parent"),
            parentThreadId: ThreadId.make("parent"),
            relationshipToParent: "subagent",
          },
          pendingBackgroundTasks: [
            { taskId: "login", kind: "command", awaited: true, needsUserAction: true },
          ],
        }),
      ]),
    );
    try {
      expect(
        h.registry
          .get(h.atom)
          .get(ENVIRONMENT)
          ?.map((value) => [value.threadId, value.status]),
      ).toEqual([[ThreadId.make("parent"), "Input"]]);
    } finally {
      h.registry.dispose();
    }
  });

  it("replaces an entire live environment, including its idle and deleted threads", () => {
    const relay = snapshot([row(ENVIRONMENT), row()]);
    const live = new Map<EnvironmentId, ReadonlyArray<AgentActivityRowProps>>([[ENVIRONMENT, []]]);
    expect(reconcileWidgetActivity(live, relay)).toEqual({
      activeCount: 1,
      workingCount: 1,
      attentionCount: 0,
      totalCount: null,
      activities: [row()],
    });
    live.set(ENVIRONMENT, [row(ENVIRONMENT, ThreadId.make("different-task"))]);
    expect(reconcileWidgetActivity(live, relay).activeCount).toBe(2);
    expect(reconcileWidgetActivity(live, relay).activities.map((value) => value.threadId)).toEqual([
      "different-task",
      "remote-thread",
    ]);
  });

  it("keeps working, input, and total counts exact across a capped scoped relay", () => {
    const localRows = [
      row(ENVIRONMENT),
      row(ENVIRONMENT, ThreadId.make("input"), "waiting_for_input"),
    ];
    const remote = snapshot([row()], 12);
    const result = reconcileWidgetActivity(new Map([[ENVIRONMENT, localRows]]), {
      ...remote,
      excludedEnvironmentIds: [ENVIRONMENT],
      aggregate: { ...remote.aggregate!, workingCount: 8, attentionCount: 4, totalCount: 20 },
    });
    expect(result).toMatchObject({
      activeCount: 14,
      workingCount: 9,
      attentionCount: 5,
      totalCount: 22,
    });
  });

  it("counts all local work before capping displayed rows", () => {
    const localRows = Array.from({ length: 8 }, (_, index) =>
      row(ENVIRONMENT, ThreadId.make(`local-${index}`)),
    );
    const result = reconcileWidgetActivity(new Map([[ENVIRONMENT, localRows]]), snapshot([row()]));
    expect(result.activeCount).toBe(9);
    expect(result.activities).toHaveLength(5);
  });

  it("does not turn an incomplete legacy count into an exact mixed count", () => {
    const relay = snapshot(
      Array.from({ length: 5 }, (_, index) => row(REMOTE, ThreadId.make(`remote-${index}`))),
      12,
    );
    expect(reconcileWidgetActivity(new Map(), relay).activeCount).toBe(12);
    expect(reconcileWidgetActivity(new Map([[ENVIRONMENT, []]]), relay).activeCount).toBeNull();
    expect(
      reconcileWidgetActivity(new Map([[ENVIRONMENT, [row(ENVIRONMENT)]]]), relay).activeCount,
    ).toBeNull();
  });

  it("distinguishes an unread relay snapshot from a confirmed empty one", () => {
    const live = new Map([[ENVIRONMENT, [row(ENVIRONMENT)]]]);
    expect(reconcileWidgetActivity(live, null).activeCount).toBeNull();
    expect(reconcileWidgetActivity(live, { aggregate: null }).activeCount).toBe(1);
  });

  it("uses an acknowledged matching exclusion scope even when remote activity is capped", () => {
    const live = new Map([[ENVIRONMENT, [row(ENVIRONMENT)]]]);
    const filtered = { ...snapshot([row()], 12), excludedEnvironmentIds: [ENVIRONMENT] };
    expect(reconcileWidgetActivity(live, filtered).activeCount).toBe(13);
    expect(reconcileWidgetActivity(new Map(), filtered).activeCount).toBeNull();
    expect(reconcileWidgetActivity(new Map([[REMOTE, []]]), filtered).activeCount).toBeNull();
  });

  it("retires expired terminal observations only from complete relay snapshots", () => {
    const observed = new Map([
      [ENVIRONMENT, [row(ENVIRONMENT, ThreadId.make("task"), "completed")]],
    ]);
    const stale = snapshot([row(ENVIRONMENT, ThreadId.make("task"))]);
    expect(retainUnconfirmedWidgetActivities(observed, new Map(), observed, stale)).toEqual(
      observed,
    );
    expect(
      retainUnconfirmedWidgetActivities(observed, new Map(), observed, { aggregate: null }).size,
    ).toBe(0);
    const active = new Map([[ENVIRONMENT, [row(ENVIRONMENT)]]]);
    expect(
      retainUnconfirmedWidgetActivities(active, new Map(), active, { aggregate: null }),
    ).toEqual(active);
    expect(
      retainUnconfirmedWidgetActivities(observed, new Map(), observed, snapshot([], 10)),
    ).toEqual(observed);
    const legacy = snapshot([]);
    expect(
      retainUnconfirmedWidgetActivities(observed, new Map(), observed, {
        aggregate: { ...legacy.aggregate!, totalCount: undefined },
      }),
    ).toEqual(observed);
    const matching = snapshot(observed.get(ENVIRONMENT)!);
    expect(retainUnconfirmedWidgetActivities(observed, new Map(), observed, matching).size).toBe(0);
    expect(retainUnconfirmedWidgetActivities(observed, observed, observed, matching)).toEqual(
      observed,
    );
  });

  it("accepts a newer relay observation but cannot retire local changes made during the read", () => {
    const observed = new Map([[ENVIRONMENT, [row(ENVIRONMENT)]]]);
    const newer = snapshot([
      {
        ...row(ENVIRONMENT, ThreadId.make("remote-thread"), "completed"),
        updatedAt: "2026-09-05T12:00:01.000Z",
      },
    ]);
    expect(retainUnconfirmedWidgetActivities(observed, new Map(), observed, newer).size).toBe(0);
    const changed = new Map([[ENVIRONMENT, [row(ENVIRONMENT)]]]);
    expect(retainUnconfirmedWidgetActivities(changed, new Map(), observed, newer)).toEqual(changed);
  });

  it("only validates empty observations when no active rows can be hidden by the cap", () => {
    const observed = new Map([[ENVIRONMENT, []]]);
    expect(
      retainUnconfirmedWidgetActivities(observed, new Map(), observed, snapshot([row()], 12)),
    ).toEqual(observed);
    expect(
      retainUnconfirmedWidgetActivities(observed, new Map(), observed, snapshot([row()])),
    ).toEqual(observed);
    const resumed = {
      ...snapshot([row(ENVIRONMENT)]),
      aggregate: { ...snapshot([row(ENVIRONMENT)]).aggregate!, totalCount: 1 },
    };
    const released = retainUnconfirmedWidgetActivities(observed, new Map(), observed, resumed);
    expect(released.size).toBe(0);
    expect(reconcileWidgetActivity(released, resumed)).toMatchObject({
      activeCount: 1,
      activities: [row(ENVIRONMENT)],
    });
    expect(
      retainUnconfirmedWidgetActivities(observed, new Map(), observed, {
        aggregate: null,
        excludedEnvironmentIds: [ENVIRONMENT],
      }),
    ).toEqual(observed);
  });
});
