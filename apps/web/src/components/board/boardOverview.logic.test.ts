import { type BoardCard, BoardCardId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  STALE_THREAD_MINUTES,
  agentAddedTasks,
  finishedDelta,
  followUpsOf,
  pastDays,
  staleMinutes,
  summaryOfCompletion,
  unlockLeaders,
} from "./boardOverview.logic";
import { finishedBy } from "./boardTasks.logic";

type Card = BoardCard & { readonly environmentId: string };

const id = (name: string) => BoardCardId.make(`card:${name}`);

const card = (name: string, fields: Partial<Card> = {}): Card => ({
  environmentId: "env",
  id: id(name),
  title: name,
  details: "",
  column: "todo",
  projectId: null,
  dueDate: null,
  pinned: false,
  sortOrder: null,
  threadIds: [],
  sideTaskId: null,
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:00:00.000Z",
  completedAt: null,
  archivedAt: null,
  parentCardId: null,
  executor: "agent",
  acceptance: "",
  blockedBy: [],
  summaryHeadline: null,
  autoAdvance: false,
  taskWorkspace: "worktree",
  docPath: null,
  startDate: null,
  startedAt: null,
  draft: false,
  moduleId: null,
  originCardId: null,
  addedByAgent: false,
  steps: [],
  homeThreadId: null,
  partOfCardId: null,
  pastThreadIds: [],
  ...fields,
});

const titles = (cards: ReadonlyArray<{ readonly title: string }>) =>
  cards.map((entry) => entry.title);

describe("unlock leaders", () => {
  it("counts a waiting task only toward its last unfinished blocker", () => {
    const cards = [
      card("design"),
      card("api"),
      card("schema", { column: "done" }),
      // Waits on design alone: design unlocks it.
      card("form", { blockedBy: [id("design")] }),
      // Design and api both still hold it: neither unlocks it on its own.
      card("email", { blockedBy: [id("design"), id("api")] }),
      // Schema is done, so design is the last one left.
      card("report", { blockedBy: [id("schema"), id("design")] }),
      card("docs", { blockedBy: [id("api")] }),
    ];
    const leaders = unlockLeaders(cards);
    expect(leaders.map((entry) => [entry.card.title, titles(entry.unlocks)])).toEqual([
      ["design", ["form", "report"]],
      ["api", ["docs"]],
    ]);
  });

  it("ignores archived blockers, finished waiting cards, and other boards", () => {
    const cards = [
      card("design"),
      card("old", { archivedAt: "2026-11-02T00:00:00.000Z" }),
      card("form", { blockedBy: [id("old"), id("design")] }),
      card("shipped", { column: "done", blockedBy: [id("design")] }),
      card("elsewhere", { environmentId: "other", blockedBy: [id("design")] }),
    ];
    const leaders = unlockLeaders(cards);
    expect(leaders.map((entry) => [entry.card.title, titles(entry.unlocks)])).toEqual([
      ["design", ["form"]],
    ]);
  });

  it("holds a requirement blocker until its tasks are done", () => {
    const cards = [
      card("pay", { column: "review" }),
      card("pay-form", { parentCardId: id("pay"), column: "done" }),
      card("ship"),
      card("ship-task", { parentCardId: id("ship") }),
      card("launch", { blockedBy: [id("pay"), id("ship")] }),
    ];
    // Pay's tasks are all done, so only ship still holds launch back.
    expect(unlockLeaders(cards).map((entry) => entry.card.title)).toEqual(["ship"]);
  });

  it("keeps the top few", () => {
    const blockers = ["a", "b", "c", "d"].map((name) => card(name));
    const waiting = ["a", "b", "b", "c", "c", "c", "d"].map((name, index) =>
      card(`w${index}`, { blockedBy: [id(name)] }),
    );
    expect(titles(unlockLeaders([...blockers, ...waiting]).map((entry) => entry.card))).toEqual([
      "c",
      "b",
      "a",
    ]);
  });
});

describe("tasks the AI added", () => {
  it("lists live, confirmed additions newest first, with where each was found", () => {
    const cards = [
      card("pay"),
      card("form", { parentCardId: id("pay") }),
      card("found-in-form", {
        addedByAgent: true,
        parentCardId: id("pay"),
        originCardId: id("form"),
        createdAt: "2026-11-03T00:00:00.000Z",
      }),
      card("found-in-pay", {
        addedByAgent: true,
        parentCardId: id("pay"),
        createdAt: "2026-11-02T00:00:00.000Z",
        column: "doing",
      }),
      card("proposed", { addedByAgent: true, draft: true }),
      card("taken-back", { addedByAgent: true, archivedAt: "2026-11-04T00:00:00.000Z" }),
      card("mine", { parentCardId: id("pay") }),
    ];
    expect(
      agentAddedTasks(cards).map((entry) => [
        entry.card.title,
        entry.foundIn?.title,
        entry.undoable,
      ]),
    ).toEqual([
      ["found-in-form", "form", true],
      ["found-in-pay", "pay", false],
    ]);
  });

  it("can no longer be taken back once a thread is on it", () => {
    const [entry] = agentAddedTasks([
      card("found", { addedByAgent: true, threadIds: [ThreadId.make("thread-1")] }),
    ]);
    expect(entry?.undoable).toBe(false);
    expect(entry?.foundIn).toBeNull();
  });
});

describe("stale threads", () => {
  const now = new Date("2026-12-01T12:00:00.000Z");

  it("flags a working thread quiet past the mark", () => {
    expect(staleMinutes("2026-12-01T11:45:00.000Z", now)).toBeNull();
    expect(
      staleMinutes(new Date(now.getTime() - STALE_THREAD_MINUTES * 60_000).toISOString(), now),
    ).toBe(STALE_THREAD_MINUTES);
    expect(staleMinutes("2026-12-01T10:00:00.000Z", now)).toBe(120);
  });
});

describe("week over week", () => {
  it("builds local days, oldest first", () => {
    const now = new Date(2026, 11, 1, 9);
    expect(pastDays(now, 3)).toEqual(["2026-11-29", "2026-11-30", "2026-12-01"]);
    expect(pastDays(now, 2, 7)).toEqual(["2026-11-23", "2026-11-24"]);
  });

  it("compares the last 7 days with the 7 before", () => {
    const dayOf = (iso: string) => iso.slice(0, 10);
    const done = (day: string) => card(day, { column: "done", completedAt: `${day}T10:00:00Z` });
    const cards = [
      done("2026-11-30"),
      done("2026-11-29"),
      done("2026-11-28"),
      done("2026-11-20"),
      // Reopened: no longer counts.
      card("reopened", { column: "doing", completedAt: null }),
    ];
    expect(
      finishedDelta(cards, dayOf, ["2026-11-28", "2026-11-29", "2026-11-30"], ["2026-11-20"]),
    ).toEqual({ current: 3, previous: 1, delta: 2 });
    expect(finishedDelta(cards, dayOf, ["2026-11-20"], ["2026-11-28", "2026-11-29"])).toEqual({
      current: 1,
      previous: 2,
      delta: -1,
    });
  });

  it("splits who finished a card the way the chart does", () => {
    expect(finishedBy(card("mine", { executor: "human", parentCardId: id("pay") }))).toBe("user");
    expect(finishedBy(card("plain"))).toBe("user");
    expect(finishedBy(card("task", { parentCardId: id("pay") }))).toBe("agent");
    expect(finishedBy(card("threaded", { threadIds: [ThreadId.make("thread-1")] }))).toBe("agent");
  });
});

describe("summaries of a delivery", () => {
  const summary = (cardId: string, createdAt: string, openItems = "") => ({
    cardId: id(cardId),
    createdAt,
    openItems,
  });

  it("takes the summary written when the card was last finished", () => {
    const task = card("form", { column: "done", completedAt: "2026-11-30T10:00:00.000Z" });
    const summaries = [
      summary("form", "2026-11-20T10:00:00.000Z"),
      summary("form", "2026-11-30T10:00:00.000Z", "Check mobile"),
      summary("other", "2026-12-01T10:00:00.000Z"),
    ];
    expect(summaryOfCompletion(task, summaries)?.openItems).toBe("Check mobile");
  });

  it("drops a summary from an earlier round once the card was reopened and finished again", () => {
    const task = card("form", { column: "done", completedAt: "2026-11-30T10:00:00.000Z" });
    expect(
      summaryOfCompletion(task, [summary("form", "2026-11-25T10:00:00.000Z", "Old")]),
    ).toBeNull();
  });

  it("keeps a summary added after the card was already done", () => {
    const task = card("form", { column: "done", completedAt: "2026-11-30T10:00:00.000Z" });
    expect(
      summaryOfCompletion(task, [summary("form", "2026-11-30T11:00:00.000Z")])?.createdAt,
    ).toBe("2026-11-30T11:00:00.000Z");
  });

  it("has nothing while summaries load", () => {
    const task = card("form", { column: "done", completedAt: "2026-11-30T10:00:00.000Z" });
    expect(summaryOfCompletion(task, null)).toBeNull();
  });

  it("lists only deliveries that left something open", () => {
    const delivered = [
      { card: "form", summary: { openItems: "  Check mobile\n" } },
      { card: "email", summary: { openItems: "   " } },
      { card: "report", summary: null },
    ];
    expect(followUpsOf(delivered)).toEqual([{ card: "form", openItems: "Check mobile" }]);
  });
});
