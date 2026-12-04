import {
  EnvironmentId,
  type OrchestrationV2ThreadShell,
  ProjectId,
  type SmartCleanupReason,
  smartCleanupRevision,
  type SmartCleanupRow,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  buildSmartCleanupView,
  mergeSmartCleanupRows,
  smartCleanupLiveDelta,
  type SmartCleanupEnvironmentInput,
  visibleSmartCleanupRows,
  withholdReadyForRemoteWork,
} from "./smartCleanup.ts";

const assessedAt = DateTime.makeUnsafe("2026-09-04T12:00:00Z");
const desk = EnvironmentId.make("desk");
const laptop = EnvironmentId.make("laptop");

/** Only the facts `smartCleanupRevision` and the active check read. */
const thread = (overrides: Partial<OrchestrationV2ThreadShell> = {}) =>
  ({
    status: "completed",
    latestRunId: null,
    latestUserMessageAt: assessedAt,
    pendingRuntimeRequest: null,
    hasActionableProposedPlan: false,
    settledOverride: null,
    settledAt: null,
    archivedAt: null,
    deletedAt: null,
    ...overrides,
  }) as OrchestrationV2ThreadShell;

const row = (
  id: string,
  reason: SmartCleanupReason,
  parentThreadId: string | null = null,
): SmartCleanupRow => ({
  threadId: ThreadId.make(id),
  projectId: ProjectId.make("project"),
  title: id,
  parentThreadId: parentThreadId === null ? null : ThreadId.make(parentThreadId),
  revision: smartCleanupRevision(thread()),
  reason,
  reasonAt: null,
  protections: [],
  requestAt: assessedAt,
  resultAt: null,
  pullRequests: [],
});

const scanned = (
  environmentId: EnvironmentId,
  rows: ReadonlyArray<SmartCleanupRow>,
  liveThreads: ReadonlyArray<readonly [string, OrchestrationV2ThreadShell]> | null = null,
): SmartCleanupEnvironmentInput => {
  const merged = mergeSmartCleanupRows({ generatedAt: assessedAt, rows }, []);
  return {
    environmentId,
    status: "scanned",
    rows: merged,
    ...smartCleanupLiveDelta(
      merged,
      liveThreads && new Map(liveThreads.map(([id, live]) => [ThreadId.make(id), live])),
    ),
  };
};

describe("buildSmartCleanupView", () => {
  it("counts every row once across environments that reuse thread ids", () => {
    const view = buildSmartCleanupView([
      scanned(desk, [
        row("a", "running"),
        row("child", "question", "a"),
        row("orphan", "follows_parent", "settled-parent"),
      ]),
      scanned(laptop, [row("a", "pull_request_merged")]),
      {
        environmentId: EnvironmentId.make("away"),
        status: "offline",
        rows: new Map(),
        changed: [],
        arrivals: 0,
      },
    ]);

    expect(view.total).toBe(4);
    expect(view.counts).toEqual({ ready: 1, needs_you: 1, gap: 0, changed: 0, waiting: 2 });
    // A child that needs the user is listed by its own outcome, not under its waiting parent.
    const child = view.entries.find((entry) => entry.threadId === "child");
    expect(child).toMatchObject({ bucket: "needs_you", parentTitle: "a" });
    expect(view.entries.find((entry) => entry.threadId === "orphan")?.parentTitle).toBeNull();
    // An offline environment is unknown, never an empty one.
    expect(view.complete).toBe(false);
    expect(view.scanning).toBe(false);
  });

  it("withdraws a Ready row once its live thread's facts change", () => {
    const watched = thread({
      pullRequests: [
        {
          host: "github.com",
          repository: "acme/app",
          number: 7,
          url: "https://github.com/acme/app/pull/7",
          source: "created",
          linkedAt: "2026-09-04T12:00:00.000Z",
          snapshot: null,
          stack: null,
        },
      ],
    });
    const view = buildSmartCleanupView([
      scanned(
        desk,
        [
          row("linked-since", "pull_request_merged"),
          row("steady", "pull_request_merged"),
          // Archiving or deleting a listed thread takes it out of the live list.
          row("archived-since", "pull_request_merged"),
          row("idle-child", "follows_parent", "steady"),
        ],
        [
          // A pull request sync changes a link without moving the thread's updatedAt.
          ["linked-since", watched],
          ["steady", thread()],
          ["new", thread()],
          ["settled-since", thread({ settledOverride: "settled", settledAt: assessedAt })],
        ],
      ),
    ]);

    expect(view.counts).toMatchObject({ ready: 1, changed: 2, waiting: 1 });
    expect(view.entries.find((entry) => entry.threadId === "linked-since")?.bucket).toBe("changed");
    expect(view.entries.find((entry) => entry.threadId === "archived-since")?.bucket).toBe(
      "changed",
    );
    expect(view.outdated).toBe(3);
  });

  it("withdraws the last listed row when the loaded live list becomes empty", () => {
    expect(
      buildSmartCleanupView([scanned(desk, [row("a", "pull_request_merged")], [])]).counts,
    ).toMatchObject({ ready: 0, changed: 1 });
  });

  it("reports a rescan while the last report's rows stay listed", () => {
    const view = buildSmartCleanupView([
      { ...scanned(desk, [row("a", "pull_request_merged")]), refreshing: true },
    ]);

    expect(view).toMatchObject({ scanning: true, total: 1 });
  });

  it("sees a thread that arrives after an empty report", () => {
    expect(buildSmartCleanupView([scanned(desk, [], [["new", thread()]])]).outdated).toBe(1);
  });
});

describe("visibleSmartCleanupRows", () => {
  it("lists only loaded, shown threads and the nested threads under them", () => {
    const rows = new Map(
      [
        row("hidden", "pull_request_merged"),
        // Idle subagents are not in the live list, so they follow the thread above them.
        row("hidden-child", "follows_parent", "hidden"),
        row("hidden-grandchild", "question", "hidden-child"),
        row("shown", "pull_request_merged"),
        row("shown-child", "follows_parent", "shown"),
        // Archived on another device: no longer loaded, so it can be a hidden thread.
        row("gone", "pull_request_merged"),
      ].map((entry) => [entry.threadId, entry] as const),
    );
    const standingOf = (threadId: ThreadId) =>
      threadId === "hidden" ? "hidden" : threadId === "shown" ? "shown" : "absent";
    const visible = visibleSmartCleanupRows(rows, standingOf);

    expect([...visible.keys()]).toEqual(["shown", "shown-child"]);
    // A hidden thread that is still active is not news either.
    expect(
      smartCleanupLiveDelta(
        visible,
        new Map([
          [ThreadId.make("hidden"), thread()],
          [ThreadId.make("shown"), thread()],
        ]),
        (threadId) => threadId === "hidden",
      ),
    ).toEqual({ changed: [], arrivals: 0 });
  });
});

describe("withholdReadyForRemoteWork", () => {
  it("makes a Ready row wait while a task it delegated to another machine is at work", () => {
    const rows = new Map(
      [
        row("ready", "pull_request_merged"),
        row("asks", "question"),
        row("idle", "pull_request_merged"),
      ].map((entry) => [entry.threadId, entry] as const),
    );
    const next = withholdReadyForRemoteWork(rows, (threadId) => threadId !== "idle");

    expect([...next.values()].map((entry) => entry.reason)).toEqual([
      "background_work",
      // A row that needs the user keeps its own reason.
      "question",
      "pull_request_merged",
    ]);
  });
});

describe("mergeSmartCleanupRows", () => {
  it("replaces an inspected row and drops one that is gone", () => {
    const rows = mergeSmartCleanupRows(
      { generatedAt: assessedAt, rows: [row("a", "pull_request_open"), row("b", "running")] },
      [
        [ThreadId.make("a"), { row: row("a", "pull_request_merged"), request: null, reply: null }],
        [ThreadId.make("b"), { row: null, request: null, reply: null }],
      ],
    );

    expect([...rows.values()].map((merged) => merged.reason)).toEqual(["pull_request_merged"]);
  });
});
