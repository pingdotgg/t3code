import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import {
  aggregateArchiveOlderPreview,
  ARCHIVE_OLDER_BATCH_SIZE,
  buildArchiveOlderThreadsPlanRequest,
  canShowArchiveOlderMenuItem,
  computeArchiveOlderTotal,
  runArchiveOlderEnvironment,
  summarizeArchiveOlderRun,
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
const configWithBatches = {
  environment: { capabilities: { threadBulkArchiveOlder: true, threadBulkArchiveBatches: true } },
} as never;
const configWithoutBulk = {
  environment: { capabilities: {} },
} as never;

describe("archiveOlderThreads.logic", () => {
  it("builds settled_before requests per environment for Projects All, project filters, and No project", () => {
    const anchor = makeThread({ id: "anchor" });
    const serverConfigs = new Map([
      [envLocal, configWithBatches],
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
        batches: true,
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
        batches: false,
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

  it("aggregates multi-environment dry-run previews", () => {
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
  });

  const noSkips = { running: 0, delegatedTasks: 0, pinned: 0, unavailable: 0 };
  const settledTarget = {
    type: "settled_before" as const,
    before: { settledAt: "2026-06-01T12:00:00.000Z", threadId: ThreadId.make("anchor") },
    anchorThreadId: ThreadId.make("anchor"),
  };
  const environment = (batches: boolean) => ({
    environmentId: envLocal,
    label: "Laptop",
    ownsAnchor: true,
    batches,
    target: settledTarget,
  });
  const executed = (archivedCount: number, next?: typeof settledTarget) =>
    AsyncResult.success({
      dryRun: false,
      eligibleCount: archivedCount,
      archivedCount,
      skipped: noSkips,
      anchorArchived: false,
      ...(next === undefined ? {} : { next }),
    });

  it("stops a batched run between calls and counts what is left", async () => {
    const stop = new AbortController();
    const calls: Array<{ limit: number | undefined; signal: AbortSignal | undefined }> = [];
    const progress: number[] = [];

    const run = await runArchiveOlderEnvironment({
      env: environment(true),
      includeAnchor: false,
      plannedCount: ARCHIVE_OLDER_BATCH_SIZE * 2 + 20,
      stop: stop.signal,
      call: async (input, signal) => {
        calls.push({ limit: input.limit, signal });
        return executed(ARCHIVE_OLDER_BATCH_SIZE, settledTarget);
      },
      onProgress: (archivedCount) => {
        progress.push(archivedCount);
        if (progress.length === 2) stop.abort();
      },
    });

    expect(calls).toEqual([
      { limit: ARCHIVE_OLDER_BATCH_SIZE, signal: undefined },
      { limit: ARCHIVE_OLDER_BATCH_SIZE, signal: undefined },
    ]);
    expect(progress).toEqual([ARCHIVE_OLDER_BATCH_SIZE, ARCHIVE_OLDER_BATCH_SIZE * 2]);
    expect(run).toMatchObject({
      archivedCount: ARCHIVE_OLDER_BATCH_SIZE * 2,
      leftCount: 20,
      failure: null,
    });
  });

  it("interrupts an older server's single call and recounts what it archived", async () => {
    const stop = new AbortController();
    const inputs: unknown[] = [];

    const run = await runArchiveOlderEnvironment({
      env: environment(false),
      includeAnchor: true,
      plannedCount: 31,
      stop: stop.signal,
      call: async (input, signal) => {
        inputs.push(input);
        if (input.dryRun) {
          return AsyncResult.success({
            dryRun: true,
            eligibleCount: 12,
            archivedCount: 0,
            skipped: noSkips,
            anchorStatus: "unavailable",
            anchorArchived: false,
          });
        }
        stop.abort();
        expect(signal?.aborted).toBe(true);
        return AsyncResult.failure(Cause.interrupt());
      },
      onProgress: () => undefined,
    });

    expect(inputs).toEqual([
      { dryRun: false, target: { ...settledTarget, includeAnchor: true } },
      { dryRun: true, target: { ...settledTarget, includeAnchor: true } },
    ]);
    expect(run).toMatchObject({
      archivedCount: 19,
      anchorArchived: true,
      leftCount: 12,
      failure: null,
    });
  });

  it("reports a lost connection or an error as a failure and keeps what was archived", async () => {
    const serverError = new Error("Database is locked");
    const run = (
      env: ReturnType<typeof environment>,
      plannedCount: number,
      results: ReadonlyArray<ReturnType<typeof executed> | AsyncResult.Failure<never, unknown>>,
    ) => {
      let call = 0;
      return runArchiveOlderEnvironment({
        env,
        includeAnchor: false,
        plannedCount,
        stop: new AbortController().signal,
        call: async () => results[call++]!,
        onProgress: () => undefined,
      });
    };
    const runs = await Promise.all([
      run(environment(true), 80, [
        executed(50, settledTarget),
        AsyncResult.failure(Cause.interrupt()),
      ]),
      run({ ...environment(true), environmentId: envRemote, label: "Desktop" }, 7, [executed(7)]),
      run({ ...environment(true), environmentId: envOld, label: "Server" }, 5, [
        AsyncResult.failure(Cause.fail(serverError)),
      ]),
    ]);

    expect(summarizeArchiveOlderRun(runs, [{ ...noSkips, pinned: 2 }])).toEqual({
      archivedCount: 57,
      leftCount: 35,
      skipped: { ...noSkips, pinned: 2 },
      anchorArchived: false,
      archivedEnvironmentIds: [envLocal, envRemote],
      failures: [
        expect.objectContaining({ label: "Laptop", connectionLost: true }),
        { label: "Server", connectionLost: false, error: serverError },
      ],
    });
  });
});
