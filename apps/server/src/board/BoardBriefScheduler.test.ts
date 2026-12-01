import { assert, it } from "@effect/vitest";
import { type BoardCard, BoardCardId, ThreadId } from "@t3tools/contracts";

import { briefCandidates, briefDue, localClock } from "./BoardBriefScheduler.ts";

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

it("writes the brief once a day, after its time", () => {
  const clock = localClock({ year: 2026, month: 11, day: 27, hour: 8, minute: 5 });
  assert.deepStrictEqual(clock, { day: "2026-11-27", time: "08:05" });
  assert.isFalse(briefDue(clock, "08:30", "2026-11-26"));
  assert.isTrue(briefDue({ ...clock, time: "08:30" }, "08:30", "2026-11-26"));
  assert.isFalse(briefDue({ ...clock, time: "09:00" }, "08:30", "2026-11-27"));
});

it("offers what waits on the user first, then work that can start", () => {
  const asking = ThreadId.make("thread:asking");
  const cards = [
    card("pay"),
    card("form", { parentCardId: id("pay"), dueDate: "2026-11-25" }),
    card("check", { column: "review" }),
    card("webhook", { column: "doing", parentCardId: id("pay"), threadIds: [asking] }),
    card("sign", { parentCardId: id("pay"), executor: "human", blockedBy: [id("form")] }),
    card("idea", { draft: true, parentCardId: id("pay") }),
  ];
  const offered = briefCandidates(cards, "2026-11-27", (entry) =>
    entry.threadIds.includes(asking) ? ["waiting"] : [],
  );
  assert.deepStrictEqual(
    offered.map((entry) => [entry.cardId, entry.action, entry.hint]),
    [
      [id("check"), "review", "an agent stopped and waits for a check"],
      [id("webhook"), "answer", "an agent asked a question"],
      [id("form"), "start", "2 days overdue"],
    ],
  );

  // As the 今天 page orders them: the user's undated work waits behind a task that is due.
  const calmFirst = [
    card("mine", { parentCardId: id("pay"), executor: "human" }),
    card("pay"),
    card("late", { parentCardId: id("pay"), dueDate: "2026-11-26" }),
  ];
  assert.deepStrictEqual(
    briefCandidates(calmFirst, "2026-11-27", () => []).map((entry) => entry.cardId),
    [id("late"), id("mine")],
  );
});
