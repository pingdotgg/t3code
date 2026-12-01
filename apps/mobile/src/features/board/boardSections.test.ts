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
});
