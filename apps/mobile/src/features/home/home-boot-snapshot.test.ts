import { isListedSettledThread } from "@t3tools/client-runtime/state/threads";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  isOlderSettledThreadShell,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  resetBootSnapshotMemoryCacheForTests,
  updateBootSnapshot,
} from "../../persistence/boot-snapshot";
import { scopedProjectKey } from "../../lib/scopedEntities";
import type { ThreadListV2ListItem } from "../threads/threadListV2";
import {
  applyBootFirstScreenShelfCounts,
  captureHomeFirstScreenSnapshot,
  homeFirstScreenFilterKey,
  homeFirstScreenSignature,
  readHomeBootFirstScreenSync,
  resetHomeBootFirstScreenCacheForTests,
  shouldSkipHomeBootSnapshotCapture,
} from "./home-boot-snapshot";

function makeProject(envId: string, projectId: string): EnvironmentProject {
  return {
    environmentId: EnvironmentId.make(envId),
    id: ProjectId.make(projectId),
    title: `Project ${projectId}`,
    workspaceRoot: `/workspace/${projectId}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    defaultThreadEnvMode: "worktree",
    scripts: [],
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
  };
}

function makeThread(envId: string, projectId: string, id: string): EnvironmentThreadShell {
  const providerInstanceId = ProviderInstanceId.make("codex");
  const threadId = ThreadId.make(id);
  return {
    environmentId: EnvironmentId.make(envId),
    connectionPhase: "offline",
    id: threadId,
    projectId: ProjectId.make(projectId),
    title: `Thread ${id}`,
    providerInstanceId,
    modelSelection: {
      instanceId: providerInstanceId,
      model: "gpt-5",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "main",
    worktreePath: null,
    lineage: {
      rootThreadId: threadId,
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    linkOrigin: null,
    delegatedFrom: null,
    handoff: null,
    workflowRun: null,
    activeProviderThreadId: null,
    latestRun: null,
    runtime: null,
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [providerInstanceId],
    goal: null,
    itemCount: 2,
    visibleItemCount: 2,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T01:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    unsettledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    pullRequests: [],
    deletedAt: null,
    source: { bulkyField: "should-be-stripped" } as unknown as EnvironmentThreadShell["source"],
  };
}

function makeThreadListItem(thread: EnvironmentThreadShell): ThreadListV2ListItem {
  return {
    type: "v2-thread",
    key: `v2-thread:${thread.environmentId}:${thread.id}`,
    item: {
      thread,
      variant: "card",
      snoozed: false,
      pinned: thread.pinnedAt !== null,
      wokeAt: null,
      isLast: false,
    },
    timeLabel: "1m",
    snoozeWakeLabelText: undefined,
    snoozePresetMinute: undefined,
    showTrailingDivider: true,
    hasQueuedMessages: false,
    reorderSupported: false,
    canMoveUp: false,
    canMoveDown: false,
  };
}

afterEach(() => {
  resetBootSnapshotMemoryCacheForTests();
  resetHomeBootFirstScreenCacheForTests();
});

describe("home-boot-snapshot", () => {
  it("captures at most 20 threads, strips connectionPhase/source bloat, and hydrates on matching filterKey", () => {
    const envId = EnvironmentId.make("env-1");
    const project = makeProject("env-1", "proj-1");
    const projectByKey = new Map([[scopedProjectKey(project.environmentId, project.id), project]]);
    const items: ThreadListV2ListItem[] = Array.from({ length: 25 }, (_, i) =>
      makeThreadListItem(makeThread("env-1", "proj-1", `thread-${i}`)),
    );
    const filterKey = homeFirstScreenFilterKey(null, null);
    const snapshot = captureHomeFirstScreenSnapshot({
      filterKey,
      items,
      layout: { workingCount: 3, snoozedCount: 2, settledCount: 14 },
      projectByKey,
      settlementEnvironmentIds: new Set([envId]),
    });

    expect(snapshot.rows).toHaveLength(20);
    expect(snapshot.shells).toHaveLength(20);
    expect(snapshot.projects).toHaveLength(1);
    expect(snapshot.settlementEnvironmentIds).toEqual(["env-1"]);
    expect(snapshot.shelfCounts).toEqual({ working: 3, snoozed: 2, settled: 14 });

    updateBootSnapshot({ homeFirstScreen: snapshot });

    // Mismatched filter must not hydrate stale rows.
    expect(readHomeBootFirstScreenSync(homeFirstScreenFilterKey("env-2", null))).toBeNull();

    const hydrated = readHomeBootFirstScreenSync(filterKey);
    expect(hydrated).not.toBeNull();
    expect(hydrated?.threads).toHaveLength(20);
    expect(hydrated?.threads[0]?.connectionPhase).toBeUndefined();
    expect(hydrated?.threads[0]?.source).toEqual({
      id: "thread-0",
      projectId: "proj-1",
      lineage: { relationshipToParent: null },
      delegatedFrom: null,
      settledOverride: null,
      settledAt: null,
    });
    expect(
      isOlderSettledThreadShell(
        hydrated!.threads[0]!.source,
        Date.parse("2026-06-01T00:00:00.000Z"),
      ),
    ).toBe(false);
    expect(
      isListedSettledThread(hydrated!.threads[0]!.source, {
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
    ).toBe(true);
    expect(hydrated?.projects).toHaveLength(1);
    expect(hydrated?.shelfCounts).toEqual({ working: 3, snoozed: 2, settled: 14 });
    expect(hydrated?.settlementEnvironmentIds.has(envId)).toBe(true);
    // Repeated reads return the cached object reference.
    expect(readHomeBootFirstScreenSync(filterKey)).toBe(hydrated);
  });

  it("overlays persisted shelf counts and appends collapsed shelves missing from top-20 rows", () => {
    const thread = makeThread("env-1", "proj-1", "t-1");
    const items: ReadonlyArray<ThreadListV2ListItem> = [
      makeThreadListItem(thread),
      {
        type: "v2-working-shelf",
        key: "v2-working-shelf",
        count: 1,
        expanded: true,
        disabled: false,
      },
    ];

    const overlaid = applyBootFirstScreenShelfCounts(
      items,
      { working: 4, snoozed: 2, settled: 19 },
      {
        workingShelfEnabled: true,
        workingShelfExpanded: true,
        snoozedShelfExpanded: false,
        settledShelfExpanded: false,
      },
    );

    expect(overlaid).toEqual([
      { ...items[0], showTrailingDivider: false },
      {
        type: "v2-working-shelf",
        key: "v2-working-shelf",
        count: 4,
        expanded: true,
        disabled: false,
      },
      {
        type: "v2-snoozed-shelf",
        key: "v2-snoozed-shelf",
        count: 2,
        expanded: false,
        disabled: false,
      },
      {
        type: "v2-settled-shelf",
        key: "v2-settled-shelf",
        count: 19,
        expanded: false,
        disabled: false,
      },
    ]);
  });

  it("produces stable signatures that change when row content or shelf counts change", () => {
    const envId = EnvironmentId.make("env-1");
    const project = makeProject("env-1", "proj-1");
    const projectByKey = new Map([[scopedProjectKey(project.environmentId, project.id), project]]);
    const thread = makeThread("env-1", "proj-1", "t-1");
    const a = captureHomeFirstScreenSnapshot({
      filterKey: "all:all",
      items: [makeThreadListItem(thread)],
      layout: { workingCount: 1, snoozedCount: 0, settledCount: 5 },
      projectByKey,
      settlementEnvironmentIds: new Set([envId]),
    });
    const b = captureHomeFirstScreenSnapshot({
      filterKey: "all:all",
      items: [makeThreadListItem(thread)],
      layout: { workingCount: 1, snoozedCount: 0, settledCount: 5 },
      projectByKey,
      settlementEnvironmentIds: new Set([envId]),
    });
    const c = captureHomeFirstScreenSnapshot({
      filterKey: "all:all",
      items: [makeThreadListItem({ ...thread, title: "Updated" })],
      layout: { workingCount: 1, snoozedCount: 0, settledCount: 5 },
      projectByKey,
      settlementEnvironmentIds: new Set([envId]),
    });

    const renamedProject = { ...project, title: "Renamed" };
    const d = captureHomeFirstScreenSnapshot({
      filterKey: "all:all",
      items: [makeThreadListItem(thread)],
      layout: { workingCount: 1, snoozedCount: 0, settledCount: 5 },
      projectByKey: new Map([
        [scopedProjectKey(project.environmentId, project.id), renamedProject],
      ]),
      settlementEnvironmentIds: new Set([envId]),
    });

    expect(homeFirstScreenSignature(a)).toBe(homeFirstScreenSignature(b));
    expect(homeFirstScreenSignature(a)).not.toBe(homeFirstScreenSignature(c));
    expect(homeFirstScreenSignature(a)).not.toBe(homeFirstScreenSignature(d));
  });

  it("inserts missing collapsed Working and Snoozed headers before Settled in canonical order", () => {
    const activeThread = makeThread("env-1", "proj-1", "active-1");
    const settledThread = makeThread("env-1", "proj-1", "settled-1");
    const items: ReadonlyArray<ThreadListV2ListItem> = [
      makeThreadListItem(activeThread),
      {
        type: "v2-settled-shelf",
        key: "v2-settled-shelf",
        count: 1,
        expanded: true,
        disabled: false,
      },
      makeThreadListItem(settledThread),
    ];

    const overlaid = applyBootFirstScreenShelfCounts(
      items,
      { working: 2, snoozed: 1, settled: 5 },
      {
        workingShelfEnabled: true,
        workingShelfExpanded: false,
        snoozedShelfExpanded: false,
        settledShelfExpanded: true,
      },
    );

    expect(overlaid.map((item) => item.key)).toEqual([
      items[0]!.key,
      "v2-working-shelf",
      "v2-snoozed-shelf",
      "v2-settled-shelf",
      items[2]!.key,
    ]);
  });

  it("round-trips settledAt as DateTime.Utc so settled-shelf predicates never throw on boot rows", () => {
    const envId = EnvironmentId.make("env-1");
    const project = makeProject("env-1", "proj-1");
    const projectByKey = new Map([[scopedProjectKey(project.environmentId, project.id), project]]);
    const settledAt = DateTime.makeUnsafe("2026-01-15T12:00:00.000Z");
    const thread = {
      ...makeThread("env-1", "proj-1", "settled-1"),
      source: {
        id: "settled-1",
        projectId: "proj-1",
        lineage: { relationshipToParent: null },
        delegatedFrom: null,
        settledOverride: "settled",
        settledAt,
      } as unknown as EnvironmentThreadShell["source"],
    };
    const snapshot = captureHomeFirstScreenSnapshot({
      filterKey: "all:all",
      items: [makeThreadListItem(thread)],
      layout: { workingCount: 0, snoozedCount: 0, settledCount: 1 },
      projectByKey,
      settlementEnvironmentIds: new Set([envId]),
    });
    updateBootSnapshot({ homeFirstScreen: snapshot });
    resetHomeBootFirstScreenCacheForTests();

    const hydrated = readHomeBootFirstScreenSync("all:all");
    const hydratedSource = hydrated!.threads[0]!.source;
    expect(isOlderSettledThreadShell(hydratedSource, Date.parse("2026-02-01T00:00:00.000Z"))).toBe(
      true,
    );
    expect(isListedSettledThread(hydratedSource, { settledAt: "2026-02-01T00:00:00.000Z" })).toBe(
      false,
    );
    expect(isListedSettledThread(hydratedSource, { settledAt: "2026-01-01T00:00:00.000Z" })).toBe(
      true,
    );
  });

  it("refuses to overwrite saved boot rows with a partial list while another environment's shell is still pending", () => {
    // Env A loaded 1 row while connected env B is still loading its shell -> must NOT clobber saved A+B rows.
    expect(
      shouldSkipHomeBootSnapshotCapture({
        visible: true,
        itemCount: 1,
        isLoadingConnections: false,
        hasSyncingConnectedEnvironment: true,
        hasConnections: true,
        hasLoadedShellSnapshot: true,
        existingBootFilterKey: "all:all",
        existingBootRowCount: 10,
        activeFilterKey: "all:all",
      }),
    ).toBe(true);

    // Hidden screen must never clobber boot rows either.
    expect(
      shouldSkipHomeBootSnapshotCapture({
        visible: false,
        itemCount: 5,
        isLoadingConnections: false,
        hasSyncingConnectedEnvironment: false,
        hasConnections: true,
        hasLoadedShellSnapshot: true,
        existingBootFilterKey: "all:all",
        existingBootRowCount: 10,
        activeFilterKey: "all:all",
      }),
    ).toBe(true);

    // Once every shell settles, capture proceeds.
    expect(
      shouldSkipHomeBootSnapshotCapture({
        visible: true,
        itemCount: 12,
        isLoadingConnections: false,
        hasSyncingConnectedEnvironment: false,
        hasConnections: true,
        hasLoadedShellSnapshot: true,
        existingBootFilterKey: "all:all",
        existingBootRowCount: 10,
        activeFilterKey: "all:all",
      }),
    ).toBe(false);
  });
});
