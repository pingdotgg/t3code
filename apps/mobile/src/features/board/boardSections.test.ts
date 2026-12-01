import { type BoardCard, BoardCardId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { boardMobileSections } from "./boardSections";

const id = (name: string) => BoardCardId.make(`card:${name}`);

const card = (name: string, fields: Partial<BoardCard> = {}): BoardCard => ({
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

describe("board on the phone", () => {
  it("shows plans to take, what waits on the user, progress and the week's finished work", () => {
    const now = Date.parse("2026-11-27T12:00:00.000Z");
    const sections = boardMobileSections(
      [
        card("pay", { column: "doing" }),
        card("design", {
          parentCardId: id("pay"),
          column: "done",
          completedAt: "2026-11-25T10:00:00.000Z",
        }),
        card("confirm", {
          parentCardId: id("pay"),
          executor: "human",
          blockedBy: [id("design")],
          createdAt: "2026-11-01T00:00:01.000Z",
        }),
        card("ci", { column: "review" }),
        card("plan", { draft: true }),
        card("plan-step", { draft: true, parentCardId: id("plan") }),
        card("old", { column: "done", completedAt: "2026-11-01T10:00:00.000Z" }),
      ],
      now,
    );
    expect(
      sections.drafts.map((draft) => [draft.requirement.title, draft.isNew, draft.tasks.length]),
    ).toEqual([["plan", true, 1]]);
    expect(sections.waiting.map((entry) => entry.title)).toEqual(["confirm", "ci"]);
    expect(
      sections.requirements.map((entry) => [entry.requirement.title, entry.done, entry.total]),
    ).toEqual([["pay", 1, 2]]);
    expect(sections.requirements[0]?.tasks.map((task) => task.title)).toEqual([
      "design",
      "confirm",
    ]);
    expect(sections.finished.map((entry) => entry.title)).toEqual(["design"]);
  });

  it("lists tasks planned together in the order they were planned", () => {
    const at = "2026-11-30T03:00:00.000Z";
    // The board lists newest first: the second of the batch comes before the first.
    const sections = boardMobileSections(
      [
        card("req", { column: "doing" }),
        card("then", { parentCardId: id("req"), createdAt: at }),
        card("first", { parentCardId: id("req"), createdAt: at }),
      ],
      Date.parse("2026-11-30T12:00:00.000Z"),
    );
    expect(sections.requirements[0]?.tasks.map((task) => task.title)).toEqual(["first", "then"]);
  });

  it("holds a task back while what its requirement waits on is not done", () => {
    const now = Date.parse("2026-11-30T12:00:00.000Z");
    const board = (legalColumn: BoardCard["column"]) =>
      boardMobileSections(
        [
          card("pay", { column: "doing" }),
          card("legal", { column: legalColumn }),
          card("refunds", { partOfCardId: id("pay"), blockedBy: [id("legal")] }),
          card("sign", { parentCardId: id("refunds"), executor: "human" }),
        ],
        now,
      );
    const held = board("doing");
    expect(held.waiting.map((entry) => entry.title)).toEqual([]);
    expect(held.requirements.find((entry) => entry.requirement.title === "refunds")?.ready).toBe(0);
    const free = board("done");
    expect(free.waiting.map((entry) => entry.title)).toEqual(["sign"]);
    expect(free.requirements.find((entry) => entry.requirement.title === "refunds")?.ready).toBe(1);
  });

  it("lists a requirement's sub-requirements with their progress, and each its requirement", () => {
    const sections = boardMobileSections(
      [
        card("pay", { column: "doing" }),
        card("design", { parentCardId: id("pay") }),
        card("refunds", { partOfCardId: id("pay"), column: "doing" }),
        card("api", { parentCardId: id("refunds"), column: "done" }),
        card("ui", { parentCardId: id("refunds") }),
        // A requirement split only into sub-requirements is listed too.
        card("audit"),
        card("logs", { partOfCardId: id("audit") }),
        card("collect", { parentCardId: id("logs") }),
      ],
      Date.parse("2026-11-30T12:00:00.000Z"),
    );
    const byTitle = (title: string) =>
      sections.requirements.find((entry) => entry.requirement.title === title);
    expect(
      byTitle("pay")?.parts.map((part) => [part.requirement.title, part.done, part.total]),
    ).toEqual([["refunds", 1, 2]]);
    expect(byTitle("pay")?.tasks.map((task) => task.title)).toEqual(["design"]);
    expect(byTitle("refunds")?.partOf?.title).toBe("pay");
    expect(byTitle("pay")?.partOf).toBeNull();
    expect(byTitle("audit")?.parts.map((part) => part.requirement.title)).toEqual(["logs"]);
  });

  it("puts a plan's sub-requirements and their tasks in its plan, with every id to answer it", () => {
    const sections = boardMobileSections(
      [
        card("pay", { draft: true }),
        card("design", { draft: true, parentCardId: id("pay") }),
        card("refunds", { draft: true, partOfCardId: id("pay") }),
        card("api", { draft: true, parentCardId: id("refunds") }),
        // A plan for a requirement already on the board that only adds a sub-requirement.
        card("audit", { column: "doing" }),
        card("logs", { draft: true, partOfCardId: id("audit") }),
      ],
      Date.parse("2026-11-30T12:00:00.000Z"),
    );
    expect(
      sections.drafts.map((draft) => [
        draft.requirement.title,
        draft.isNew,
        draft.tasks.map((task) => task.title),
        draft.parts.map((part) => [part.requirement.title, part.tasks.map((task) => task.title)]),
        [...draft.planIds].sort(),
      ]),
    ).toEqual([
      ["pay", true, ["design"], [["refunds", ["api"]]], [id("api"), id("design"), id("refunds")]],
      ["audit", false, [], [["logs", []]], [id("logs")]],
    ]);
    expect(sections.requirements).toEqual([]);
  });

  it("lists deleted cards without the tasks that went with them", () => {
    const at = "2026-11-30T10:00:00.000Z";
    const sections = boardMobileSections(
      [
        card("pay", { column: "doing" }),
        card("design", { parentCardId: id("pay") }),
        card("old-step", { parentCardId: id("pay"), archivedAt: "2026-11-29T10:00:00.000Z" }),
        card("audit", { archivedAt: at }),
        card("logs", { parentCardId: id("audit"), archivedAt: at }),
        card("collect", { parentCardId: id("audit"), archivedAt: at }),
      ],
      Date.parse("2026-11-30T12:00:00.000Z"),
    );
    expect(sections.archived.map((entry) => [entry.card.title, entry.tasks])).toEqual([
      ["audit", 2],
      ["old-step", 0],
    ]);
  });
});
