import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  aggregateArchiveOlderExecution,
  aggregateArchiveOlderPreview,
  buildArchiveOlderThreadsPlanRequest,
  canShowArchiveOlderMenuItem,
  computeArchiveOlderTotal,
  type ArchiveOlderAnchorThread,
} from "./archiveOlderThreads.logic";

const envLocal = EnvironmentId.make("env-local");
const envRemote = EnvironmentId.make("env-remote");
const envOld = EnvironmentId.make("env-old");
const projectA = ProjectId.make("project-a");
const projectB = ProjectId.make("project-b");
const scratchLocal = ProjectId.make("scratch-local");
const scratchRemote = ProjectId.make("scratch-remote");

function makeThread(
  overrides: Partial<Omit<ArchiveOlderAnchorThread, "id">> & { readonly id: string },
): ArchiveOlderAnchorThread {
  return {
    environmentId: envLocal,
    projectId: projectA,
    title: overrides.id,
    settledAt: "2026-06-01T12:00:00.000Z",
    latestUserMessageAt: null,
    latestRun: null,
    updatedAt: "2026-06-01T12:00:00.000Z",
    ...overrides,
    id: ThreadId.make(overrides.id),
  };
}

const configWithBulk = {
  environment: { capabilities: { threadBulkArchiveOlder: true } },
} as never;
const configWithoutBulk = {
  environment: { capabilities: {} },
} as never;

describe("archiveOlderThreads.logic", () => {
  it("builds settled_before requests per environment for Projects All, project filters, and No project", () => {
    const anchor = makeThread({ id: "anchor" });
    const serverConfigs = new Map([
      [envLocal, configWithBulk],
      [envRemote, configWithBulk],
      [envOld, configWithoutBulk],
    ]);
    const noProjectTabKeys = new Set([
      `${envLocal}:${scratchLocal}`,
      `${envRemote}:${scratchRemote}`,
    ]);

    const allProjectsPlan = buildArchiveOlderThreadsPlanRequest({
      section: "settled",
      anchor,
      threadTab: "projects",
      excludeAgentCreated: false,
      scopedProjectGroups: [],
      boringFolder: null,
      activeThreads: [],
      noProjectTabKeys,
      connectedEnvironmentIds: [envLocal, envRemote, envOld],
      serverConfigs,
      environmentLabelOf: (id) => id,
      canOperateEnvironment: (id) => id !== envRemote,
    });

    expect(allProjectsPlan?.scope).toEqual({ kind: "all-projects" });
    expect(allProjectsPlan?.environments).toEqual([
      {
        environmentId: envLocal,
        label: envLocal,
        ownsAnchor: true,
        target: {
          type: "settled_before",
          before: { settledAt: "2026-06-01T12:00:00.000Z", threadId: ThreadId.make("anchor") },
          anchorThreadId: ThreadId.make("anchor"),
          excludedProjectIds: [scratchLocal],
        },
      },
    ]);
    expect(allProjectsPlan?.excludedEnvironments).toEqual([
      { environmentId: envRemote, label: envRemote, reason: "read-only" },
      { environmentId: envOld, label: envOld, reason: "unsupported" },
    ]);

    const filteredPlan = buildArchiveOlderThreadsPlanRequest({
      section: "settled",
      anchor,
      threadTab: "projects",
      excludeAgentCreated: false,
      scopedProjectGroups: [
        {
          displayName: "T3 Code",
          memberProjectRefs: [
            { environmentId: envLocal, projectId: projectA },
            { environmentId: envRemote, projectId: projectB },
          ],
        },
      ],
      boringFolder: null,
      activeThreads: [],
      noProjectTabKeys,
      connectedEnvironmentIds: [envLocal, envRemote],
      serverConfigs,
      environmentLabelOf: (id) => id,
      canOperateEnvironment: () => true,
    });
    expect(filteredPlan?.scope).toEqual({ kind: "projects", names: ["T3 Code"] });
    expect(filteredPlan?.environments.map((env) => env.target)).toEqual([
      {
        type: "settled_before",
        before: { settledAt: "2026-06-01T12:00:00.000Z", threadId: ThreadId.make("anchor") },
        anchorThreadId: ThreadId.make("anchor"),
        projectIds: [projectA],
      },
      {
        type: "settled_before",
        before: { settledAt: "2026-06-01T12:00:00.000Z", threadId: ThreadId.make("anchor") },
        projectIds: [projectB],
      },
    ]);

    const noProjectPlan = buildArchiveOlderThreadsPlanRequest({
      section: "settled",
      anchor: makeThread({ id: "scratch-anchor", projectId: scratchLocal }),
      threadTab: "no-project",
      excludeAgentCreated: true,
      scopedProjectGroups: [],
      boringFolder: null,
      activeThreads: [],
      noProjectTabKeys,
      connectedEnvironmentIds: [envLocal, envRemote],
      serverConfigs,
      environmentLabelOf: (id) => id,
      canOperateEnvironment: () => true,
    });
    expect(noProjectPlan?.scope).toEqual({ kind: "no-project", excludeAgentCreated: true });
    expect(noProjectPlan?.environments[0]?.target).toMatchObject({
      type: "settled_before",
      projectIds: [scratchLocal],
      excludeAgentCreated: true,
    });
  });

  it("scopes boring-mode active threads to the full folder list including collapsed older rows", () => {
    const first = makeThread({ id: "a-1" });
    const anchor = makeThread({ id: "a-2" });
    const visibleOlder = makeThread({ id: "a-3" });
    const collapsedOlder = makeThread({ id: "a-4" });
    const otherProjectThread = makeThread({ id: "b-1", projectId: projectB });

    const plan = buildArchiveOlderThreadsPlanRequest({
      section: "active",
      anchor,
      threadTab: "projects",
      excludeAgentCreated: false,
      scopedProjectGroups: [],
      boringFolder: {
        displayName: "Project A",
        threads: [first, anchor, visibleOlder, collapsedOlder],
      },
      activeThreads: [first, anchor, visibleOlder, collapsedOlder, otherProjectThread],
      noProjectTabKeys: new Set(),
      connectedEnvironmentIds: [envLocal],
      serverConfigs: new Map([[envLocal, configWithBulk]]),
      environmentLabelOf: (id) => id,
      canOperateEnvironment: () => true,
    });

    expect(plan?.scope).toEqual({ kind: "projects", names: ["Project A"] });
    expect(plan?.environments).toEqual([
      {
        environmentId: envLocal,
        label: envLocal,
        ownsAnchor: true,
        target: {
          type: "active_threads",
          threadIds: [ThreadId.make("a-3"), ThreadId.make("a-4")],
          anchorThreadId: ThreadId.make("a-2"),
        },
      },
    ]);
  });

  it("hides menu item on unsupported servers, search results, non-chronological sections, and the very last settled row with no unloaded rows", () => {
    const t1 = makeThread({ id: "s-1" });
    const t2 = makeThread({ id: "s-2" });
    const base = {
      fromSearch: false,
      section: "settled",
      anchor: t2,
      threadTab: "projects" as const,
      excludeAgentCreated: false,
      scopedProjectGroups: [],
      boringFolder: null,
      activeThreads: [],
      settledThreads: [t1, t2],
      unloadedSettledCount: 0,
      olderSettledFailed: false,
      noProjectTabKeys: new Set<string>(),
      connectedEnvironmentIds: [envLocal],
      serverConfigs: new Map([[envLocal, configWithBulk]]),
      environmentLabelOf: (id: EnvironmentId) => id,
    };

    expect(canShowArchiveOlderMenuItem(base)).toBe(false);
    expect(canShowArchiveOlderMenuItem({ ...base, unloadedSettledCount: 40 })).toBe(true);
    expect(canShowArchiveOlderMenuItem({ ...base, anchor: t1 })).toBe(true);
    expect(canShowArchiveOlderMenuItem({ ...base, anchor: t1, fromSearch: true })).toBe(false);
    expect(canShowArchiveOlderMenuItem({ ...base, anchor: t1, section: "pinned" })).toBe(false);
    expect(canShowArchiveOlderMenuItem({ ...base, anchor: t1, section: "snoozed" })).toBe(false);
    expect(
      canShowArchiveOlderMenuItem({
        ...base,
        anchor: t1,
        serverConfigs: new Map([[envLocal, configWithoutBulk]]),
      }),
    ).toBe(false);
  });

  it("aggregates multi-environment dry-run previews and execution summaries", () => {
    const preview = aggregateArchiveOlderPreview([
      {
        ownsAnchor: true,
        result: {
          dryRun: true,
          eligibleCount: 10,
          archivedCount: 0,
          skipped: { running: 1, delegatedTasks: 0, pinned: 0, unavailable: 0 },
          anchorStatus: "eligible",
          anchorArchived: false,
        },
      },
      {
        ownsAnchor: false,
        result: {
          dryRun: true,
          eligibleCount: 5,
          archivedCount: 0,
          skipped: { running: 0, delegatedTasks: 2, pinned: 1, unavailable: 0 },
          anchorArchived: false,
        },
      },
    ]);

    expect(preview).toEqual({
      olderEligibleCount: 15,
      skipped: { running: 1, delegatedTasks: 2, pinned: 1, unavailable: 0 },
      anchorStatus: "eligible",
    });
    expect(computeArchiveOlderTotal(preview, false)).toBe(15);
    expect(computeArchiveOlderTotal(preview, true)).toBe(16);

    const execution = aggregateArchiveOlderExecution(
      [
        {
          environmentId: envLocal,
          result: {
            dryRun: false,
            eligibleCount: 11,
            archivedCount: 11,
            skipped: { running: 1, delegatedTasks: 0, pinned: 0, unavailable: 0 },
            anchorStatus: "eligible",
            anchorArchived: true,
          },
        },
      ],
      [{ running: 0, delegatedTasks: 2, pinned: 0, unavailable: 0 }],
    );
    expect(execution).toEqual({
      archivedCount: 11,
      skipped: { running: 1, delegatedTasks: 2, pinned: 0, unavailable: 0 },
      anchorArchived: true,
      archivedEnvironmentIds: [envLocal],
    });
  });
});
