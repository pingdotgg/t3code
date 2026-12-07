import { describe, expect, it } from "vite-plus/test";

import {
  buildKanbanBoard,
  nextKanbanTaskNumber,
  resolveThreadKanbanColumn,
  splitKanbanTaskTitle,
} from "./kanbanBoard.logic";

type Thread = Parameters<typeof resolveThreadKanbanColumn>[0] & { readonly key: string };

const NOW = "2026-12-06T12:00:00.000Z";

function thread(overrides: Partial<Thread> = {}): Thread {
  return {
    key: "env:t1",
    archivedAt: null,
    deletedAt: null,
    lineage: { relationshipToParent: null, parentThreadId: null },
    settledOverride: null,
    settledAt: null,
    unsettledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pullRequests: [],
    latestRun: null,
    lastVisitedAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    runtime: null,
    remoteWorking: false,
    pendingBackgroundTasks: [],
    updatedAt: "2026-12-06T10:00:00.000Z",
    ...overrides,
  } as unknown as Thread;
}

const openPr = {
  host: "gitlab.infomaniak.ch",
  repository: "team/app",
  number: 12,
  url: "https://gitlab.infomaniak.ch/team/app/-/merge_requests/12",
  source: "manual",
  linkedAt: "2026-12-05T10:00:00.000Z",
  snapshot: { state: "open", syncedAt: "2026-12-06T09:00:00.000Z" },
  stack: null,
};

describe("resolveThreadKanbanColumn", () => {
  it("places threads from their state", () => {
    expect(resolveThreadKanbanColumn(thread(), NOW)).toBe("in_progress");
    expect(resolveThreadKanbanColumn(thread({ hasPendingUserInput: true }), NOW)).toBe("your_turn");
    const withPr = { pullRequests: [openPr] } as unknown as Partial<Thread>;
    expect(resolveThreadKanbanColumn(thread(withPr), NOW)).toBe("need_review");
    expect(
      resolveThreadKanbanColumn(
        thread({ settledOverride: "settled", settledAt: "2026-12-05T12:00:00.000Z" }),
        NOW,
      ),
    ).toBe("done");
  });

  it("sends every finished run nobody looked at to your turn, opened before or not", () => {
    const run = {
      latestRun: { status: "completed", completedAt: "2026-12-06T11:00:00.000Z" },
    } as unknown as Partial<Thread>;
    expect(resolveThreadKanbanColumn(thread(run), NOW)).toBe("your_turn");
    expect(
      resolveThreadKanbanColumn(thread({ ...run, lastVisitedAt: "2026-12-06T10:30:00.000Z" }), NOW),
    ).toBe("your_turn");
    expect(
      resolveThreadKanbanColumn(thread({ ...run, lastVisitedAt: "2026-12-06T11:30:00.000Z" }), NOW),
    ).toBe("in_progress");
  });

  it("leaves out old done threads and subagents", () => {
    expect(
      resolveThreadKanbanColumn(
        thread({ settledOverride: "settled", settledAt: "2026-10-01T12:00:00.000Z" }),
        NOW,
      ),
    ).toBeNull();
    expect(
      resolveThreadKanbanColumn(
        thread({ lineage: { relationshipToParent: "subagent" } } as Partial<Thread>),
        NOW,
      ),
    ).toBeNull();
  });
});

describe("buildKanbanBoard", () => {
  const card = {
    id: "c1",
    title: "Fix login",
    notes: "",
    images: [],
    createdAt: "2026-12-06T08:00:00.000Z",
    threadKey: null,
    kind: null,
    trelloUrl: null,
    mergeRequestUrl: null,
  };

  it("puts manual cards in the backlog and follows hand placement and archiving", () => {
    const board = buildKanbanBoard({
      threads: [thread()],
      threadKeyOf: (entry) => entry.key,
      cards: [card],
      overrides: { "thread:env:t1": { archivedAt: NOW }, "card:c1": { column: "waiting" } },
      now: NOW,
    });
    expect(board.columns.waiting.map((entry) => entry.key)).toEqual(["card:c1"]);
    expect(board.columns.waiting[0]?.placedByHand).toBe(true);
    expect(board.archived.map((entry) => entry.key)).toEqual(["thread:env:t1"]);
  });

  it("lets a newer reply take a dragged card back to your turn", () => {
    const replied = thread({
      latestRun: { status: "completed", completedAt: "2026-12-06T11:00:00.000Z" },
      lastVisitedAt: "2026-12-06T10:00:00.000Z",
    } as unknown as Partial<Thread>);
    const layout = (placedAt: string) =>
      buildKanbanBoard({
        threads: [replied],
        threadKeyOf: (entry) => entry.key,
        cards: [],
        overrides: { "thread:env:t1": { column: "waiting", placedAt } },
        now: NOW,
      });
    expect(layout("2026-12-06T10:30:00.000Z").columns.your_turn.map((entry) => entry.key)).toEqual([
      "thread:env:t1",
    ]);
    expect(layout("2026-12-06T11:30:00.000Z").columns.waiting.map((entry) => entry.key)).toEqual([
      "thread:env:t1",
    ]);
  });

  it("sends a dragged card to Done once its merge request merges, unless dragged after", () => {
    const merged = thread({
      pullRequests: [
        {
          ...openPr,
          snapshot: {
            state: "merged",
            mergedAt: "2026-12-06T11:00:00.000Z",
            syncedAt: "2026-12-06T11:05:00.000Z",
          },
        },
      ],
    } as unknown as Partial<Thread>);
    const layout = (placedAt: string) =>
      buildKanbanBoard({
        threads: [merged],
        threadKeyOf: (entry) => entry.key,
        cards: [],
        overrides: { "thread:env:t1": { column: "need_review", placedAt } },
        now: NOW,
      });
    expect(layout("2026-12-06T10:30:00.000Z").columns.done.map((entry) => entry.key)).toEqual([
      "thread:env:t1",
    ]);
    expect(
      layout("2026-12-06T11:30:00.000Z").columns.need_review.map((entry) => entry.key),
    ).toEqual(["thread:env:t1"]);
  });

  it("shows a thread started from a card once, on the card", () => {
    const board = buildKanbanBoard({
      threads: [thread({ hasPendingApprovals: true })],
      threadKeyOf: (entry) => entry.key,
      cards: [{ ...card, threadKey: "env:t1" }],
      overrides: {},
      now: NOW,
    });
    expect(board.columns.your_turn.map((entry) => entry.key)).toEqual(["card:c1"]);
    expect(board.columns.in_progress).toEqual([]);
  });

  it("sends colleagues' requests to review, once, apart from your own", () => {
    const withPr = thread({ pullRequests: [openPr] } as unknown as Partial<Thread>);
    const otherUrl = "https://gitlab.infomaniak.ch/team/app/-/merge_requests/40";
    const layout = (isColleague: boolean) =>
      buildKanbanBoard({
        threads: [withPr],
        threadKeyOf: (entry) => entry.key,
        cards: [],
        overrides: {},
        now: NOW,
        isColleaguePullRequest: () => isColleague,
        reviewRequests: [
          { url: openPr.url, updatedAt: NOW },
          { url: otherUrl, updatedAt: NOW },
        ],
      });
    expect(layout(false).columns.need_review.map((entry) => entry.key)).toEqual(["thread:env:t1"]);
    expect(layout(true).columns.to_review.map((entry) => entry.key)).toEqual([
      `review:${otherUrl}`,
      "thread:env:t1",
    ]);
  });
});

describe("coordinator tasks", () => {
  it("reads the task number off a title", () => {
    expect(splitKanbanTaskTitle("[T12] Fix login redirect")).toEqual({
      task: 12,
      text: "Fix login redirect",
    });
    expect(splitKanbanTaskTitle("Fix [T3] later")).toEqual({ task: null, text: "Fix [T3] later" });
    expect(splitKanbanTaskTitle("[T4]")).toEqual({ task: 4, text: "[T4]" });
  });

  it("numbers the next task one above the highest", () => {
    expect(nextKanbanTaskNumber([])).toBe(0);
    expect(nextKanbanTaskNumber(["[T0] a", "[T7] b", "Coordinator", "[T2] c"])).toBe(8);
  });

  it("keeps the coordinator's own thread off the board", () => {
    const board = buildKanbanBoard({
      threads: [thread(), thread({ key: "env:coordinator" } as Partial<Thread>)],
      threadKeyOf: (entry) => entry.key,
      cards: [],
      overrides: {},
      now: NOW,
      hiddenThreadKeys: new Set(["env:coordinator"]),
    });
    expect(board.columns.in_progress.map((entry) => entry.key)).toEqual(["thread:env:t1"]);
  });
});
