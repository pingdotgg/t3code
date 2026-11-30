import { type BoardCard, BoardCardId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  type ThreadActivity,
  applyBrief,
  briefHint,
  draftPlans,
  joinDocPath,
  lastSevenDays,
  matchDecisions,
  mergeTodayList,
  parseDecisionLines,
  planToday,
  requirementProgress,
  taskPrompt,
  taskState,
  upcomingDue,
} from "./boardTasks.logic";

type Card = BoardCard & { readonly key: string };

const id = (name: string) => BoardCardId.make(`card:${name}`);

const card = (name: string, fields: Partial<BoardCard> = {}): Card => ({
  id: id(name),
  key: name,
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
  ...fields,
});

describe("task state", () => {
  it("is ready once everything it waits on is done", () => {
    const design = card("design", { parentCardId: id("pay"), column: "done" });
    const form = card("form", { parentCardId: id("pay"), blockedBy: [id("design")] });
    const email = card("email", { parentCardId: id("pay"), blockedBy: [id("form")] });
    const byId = new Map([design, form, email].map((entry) => [entry.id, entry]));
    expect([design, form, email].map((entry) => taskState(entry, byId))).toEqual([
      "done",
      "ready",
      "waiting",
    ]);
    expect(requirementProgress([design, form, email], byId)).toEqual({
      done: 1,
      doing: 0,
      ready: 1,
      waiting: 1,
      total: 3,
    });
  });

  it("does not wait on a blocker that was archived or deleted", () => {
    const gone = card("gone", { archivedAt: "2026-11-02T00:00:00.000Z" });
    const task = card("task", { blockedBy: [id("gone"), id("missing")] });
    expect(taskState(task, new Map([[gone.id, gone]]))).toBe("ready");
  });
});

describe("today's list", () => {
  const today = "2026-11-26";
  const working = ThreadId.make("thread:working");
  const asking = ThreadId.make("thread:asking");
  const activity: Record<string, ThreadActivity> = { [working]: "working", [asking]: "waiting" };
  const threadActivity = (entry: Card) =>
    entry.threadIds.map((thread) => activity[thread] ?? "idle");

  it("puts what waits on the user first, then agent work by due date", () => {
    const cards = [
      card("pay", { dueDate: "2026-11-27", column: "doing" }),
      card("form", { parentCardId: id("pay") }),
      card("later", { parentCardId: id("rust") }),
      card("rust", { dueDate: "2026-12-20" }),
      card("ci", { column: "review", dueDate: "2026-11-25" }),
      card("login", { column: "doing", threadIds: [asking] }),
      card("webhook", { parentCardId: id("pay"), column: "doing", threadIds: [working] }),
      card("sign", { parentCardId: id("pay"), executor: "human" }),
      card("note", {}),
    ];
    const plan = planToday({ cards, today, threadActivity });
    expect(plan.items.map((item) => [item.card.key, item.action, item.reason.kind])).toEqual([
      ["ci", "review", "overdue"],
      ["login", "answer", "asking"],
      ["sign", "do", "dueSoon"],
      ["form", "start", "dueSoon"],
      ["later", "start", "none"],
    ]);
    // A requirement with tasks is never on the list itself, nor is an undated plain card.
    expect(plan.more).toEqual([]);
  });

  it("keeps the morning's order and ticks off what got handled", () => {
    const ci = card("ci", { column: "review" });
    const form = card("form", { parentCardId: id("pay") });
    const first = mergeTodayList(
      null,
      "2026-11-26",
      [
        { card: ci, action: "review", reason: { kind: "stopped" } },
        { card: form, action: "start", reason: { kind: "none" } },
      ],
      () => undefined,
    );
    expect(first.memory.keys).toEqual(["ci", "form"]);

    const email = card("email", { parentCardId: id("pay") });
    const later = mergeTodayList(
      first.memory,
      "2026-11-26",
      [{ card: email, action: "start", reason: { kind: "unblocked" } }],
      (key) => ({ ci, form })[key],
    );
    expect(
      later.entries.map((entry) => [entry.item.card.key, entry.item.action, entry.handled]),
    ).toEqual([
      ["ci", "review", true],
      ["form", "start", true],
      ["email", "start", false],
    ]);

    // The next day starts over.
    const tomorrow = mergeTodayList(later.memory, "2026-11-27", [], () => ci);
    expect(tomorrow.entries).toEqual([]);
  });
});

describe("looking back and ahead", () => {
  it("counts the week's finished cards by who finished them", () => {
    const days = ["2026-11-25", "2026-11-26"];
    const cards = [
      card("a", { column: "done", completedAt: "2026-11-25", parentCardId: id("x") }),
      card("b", { column: "done", completedAt: "2026-11-26" }),
      card("c", {
        column: "done",
        completedAt: "2026-11-26",
        executor: "human",
        parentCardId: id("x"),
      }),
      card("d", { column: "todo", completedAt: null }),
    ];
    expect(lastSevenDays(cards, (iso) => iso.slice(0, 10), days)).toEqual([
      { day: "2026-11-25", agent: 1, user: 0 },
      { day: "2026-11-26", agent: 0, user: 2 },
    ]);
  });

  it("lists top-level cards due within a week, late ones first", () => {
    const cards = [
      card("late", { dueDate: "2026-11-20" }),
      card("soon", { dueDate: "2026-11-28" }),
      card("far", { dueDate: "2026-12-20" }),
      card("task", { dueDate: "2026-11-27", parentCardId: id("late") }),
      card("done", { dueDate: "2026-11-27", column: "done" }),
    ];
    expect(upcomingDue(cards, "2026-11-26").map((entry) => entry.key)).toEqual(["late", "soon"]);
  });
});

describe("handing work over", () => {
  it("starts a task's thread from its requirement, its bar and its upstream", () => {
    const design = card("Design doc", {
      parentCardId: id("pay"),
      summaryHeadline: "Use the hosted element",
    });
    const task = card("Payment form", {
      parentCardId: id("pay"),
      details: "Embed it in checkout.",
      acceptance: "- [ ] Errors show inline",
      blockedBy: [design.id],
    });
    expect(taskPrompt(task, card("Take payments"), [design, task])).toBe(
      [
        "Payment form",
        "Part of: Take payments",
        "Embed it in checkout.",
        "Done when:\n- [ ] Errors show inline",
        "Finished before this:\n- Design doc: Use the hosted element",
        "When this task is done, call board_complete_task with a summary of what you did and decided.",
      ].join("\n\n"),
    );
  });

  it("asks a task to commit when later tasks start from its branch in worktrees", () => {
    const first = card("Add sub", { parentCardId: id("calc") });
    const next = card("Document it", { parentCardId: id("calc"), blockedBy: [first.id] });
    const commit = "commit your changes on this branch";
    const worktrees = card("Calc", { taskWorkspace: "worktree" });
    expect(taskPrompt(first, worktrees, [first, next])).toContain(commit);
    // Nothing waits on the last task, and a shared checkout already sees uncommitted work.
    expect(taskPrompt(next, worktrees, [first, next])).not.toContain(commit);
    expect(
      taskPrompt(first, card("Calc", { taskWorkspace: "shared" }), [first, next]),
    ).not.toContain(commit);
  });

  it("reads decisions one per line, with an optional reason after a dash", () => {
    expect(parseDecisionLines("- Hosted element — no card data here\nNo retries\n\n")).toEqual([
      { decision: "Hosted element", reason: "no card data here" },
      { decision: "No retries", reason: "" },
    ]);
  });
});

describe("decisions", () => {
  it("matches every word across the decision, its reason and the card titles", () => {
    const pay = card("Take payments");
    const design = card("Design doc", { parentCardId: pay.id });
    const entry = (cardName: string, decision: string, reason: string) => ({
      summaryId: `summary:${decision}`,
      cardId: id(cardName),
      threadId: null,
      author: "agent" as const,
      decision,
      reason,
      createdAt: "2026-11-02T00:00:00.000Z",
    });
    const entries = [
      entry("Design doc", "Hosted element", "No card data on our servers"),
      entry("Design doc", "Retry twice", "Networks drop"),
      entry("Hidden card", "Not shown", ""),
    ];
    const cards = [pay, design];
    expect(matchDecisions(entries, cards, "").map((row) => row.entry.decision)).toEqual([
      "Hosted element",
      "Retry twice",
    ]);
    expect(matchDecisions(entries, cards, "card  SERVERS")).toHaveLength(1);
    // The requirement's title finds its tasks' decisions.
    const [first] = matchDecisions(entries, cards, "payments hosted");
    expect([first?.card.id, first?.requirement?.id]).toEqual([design.id, pay.id]);
    expect(matchDecisions(entries, cards, "refund")).toEqual([]);
  });
});

describe("document paths", () => {
  it("joins in the server's own path style", () => {
    expect(joinDocPath("C:\\Users\\me\\board-docs\\", "Shop/2026-11 Pay/01 Form.md")).toBe(
      "C:\\Users\\me\\board-docs\\Shop\\2026-11 Pay\\01 Form.md",
    );
    expect(joinDocPath("/home/me/board-docs", "Shop/2026-11 Pay")).toBe(
      "/home/me/board-docs/Shop/2026-11 Pay",
    );
  });
});

describe("the day's brief", () => {
  it("orders today's list by the brief's picks and keeps the rest behind them", () => {
    const plan = planToday({
      cards: [
        card("check", { column: "review" }),
        card("form", { parentCardId: id("pay"), dueDate: "2026-11-20" }),
        card("pay"),
        card("email", { executor: "human", parentCardId: id("pay") }),
      ],
      today: "2026-11-27",
      threadActivity: () => [],
    });
    expect(
      plan.candidates.map((item) => [item.card.key, item.action, briefHint(item.reason)]),
    ).toEqual([
      ["check", "review", "an agent stopped and waits for a check"],
      ["form", "start", "7 days overdue"],
      ["email", "do", ""],
    ]);
    const briefed = applyBrief(plan, {
      items: [
        { cardId: id("form"), reason: "Checkout waits on it" },
        { cardId: id("gone"), reason: "no longer offered" },
        { cardId: id("check"), reason: "" },
      ],
    });
    expect(briefed.items.map((item) => [item.card.key, item.reason])).toEqual([
      ["form", { kind: "brief", text: "Checkout waits on it" }],
      ["check", { kind: "stopped" }],
    ]);
    expect(briefed.more.map((entry) => entry.key)).toEqual(["email"]);
    expect(applyBrief(plan, null).items).toEqual(plan.items);
  });
});

describe("proposed plans", () => {
  it("groups draft tasks under a new requirement or the card they split", () => {
    const env = (entry: Card) => ({ ...entry, environmentId: "local" });
    const lone = env(card("lone"));
    const fresh = env(card("fresh", { draft: true, createdAt: "2026-11-05T00:00:00.000Z" }));
    const step = env(card("step", { draft: true, parentCardId: id("fresh") }));
    const split = env(card("split", { draft: true, parentCardId: id("lone") }));
    const plans = draftPlans([lone], [fresh, step, split]);
    expect(
      plans.map((plan) => [plan.requirement.key, plan.isNew, plan.tasks.map((t) => t.key)]),
    ).toEqual([
      ["fresh", true, ["step"]],
      ["lone", false, ["split"]],
    ]);
  });
});
