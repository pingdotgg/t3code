import { type BoardCard, BoardCardId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  type ThreadActivity,
  parseStepLines,
  applyBrief,
  planIdsOf,
  planRowsOf,
  briefHint,
  draftPlans,
  elapsedClock,
  groupDecisions,
  joinDocPath,
  lastSevenDays,
  matchDecisions,
  mergeTodayList,
  openTasksOf,
  parseDecisionLines,
  planToday,
  requirementProgress,
  stepProgress,
  taskPrompt,
  taskRunOf,
  taskState,
  tasksOf,
  toggleOpen,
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
  steps: [],
  homeThreadId: null,
  partOfCardId: null,
  pastThreadIds: [],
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

  it("waits on what its requirement waits on too", () => {
    // A sub-requirement starts after the whole's "api"; its own first task waits with it.
    const api = card("api", { parentCardId: id("pay") });
    const refunds = card("refunds", { partOfCardId: id("pay"), blockedBy: [id("api")] });
    const endpoint = card("endpoint", { parentCardId: id("refunds") });
    const byId = new Map([api, refunds, endpoint].map((entry) => [entry.id, entry]));
    expect(taskState(endpoint, byId)).toBe("waiting");
    const done = new Map(byId).set(api.id, { ...api, column: "done" });
    expect(taskState(endpoint, done)).toBe("ready");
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
        "If you have the board_set_steps tool, keep this task's steps on the board with it: start from the steps planned above when there are any, keeping their wording and done-when (if more than 12 of them are still to do, merge those into a few stages first), or list your own before you start: usually 3 to 8 stages that can each be checked once done, each with a short done-when, the small actions inside a stage not listed. Call it again as you go: mark the step you are on running, and a step done once its done-when holds, with what came of it in `result` when there is something to note (a PR number, a version). Add steps when more work turns up (a send-back, or something the user asks for). Work that should be delivered on its own is not a step: add it to the requirement with board_add_task.",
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

  it("groups decisions by day, naming each card once for the decisions in a row on it", () => {
    const form = card("Form");
    const api = card("Api");
    const row = (on: typeof form, decision: string, createdAt: string) => ({
      entry: {
        summaryId: `summary:${decision}`,
        cardId: on.id,
        threadId: null,
        author: "agent" as const,
        decision,
        reason: "",
        createdAt,
      },
      card: on,
      requirement: null,
    });
    const groups = groupDecisions(
      [
        row(form, "Hosted element", "2026-11-30T10:00:00.000Z"),
        row(form, "Inline errors", "2026-11-30T09:00:00.000Z"),
        row(api, "Cursor paging", "2026-11-30T08:00:00.000Z"),
        row(form, "No retries", "2026-11-29T08:00:00.000Z"),
      ],
      (iso) => iso.slice(0, 10),
    );
    expect(
      groups.map((group) => [
        group.day,
        group.sources.map((source) => [source.card.title, source.rows.length]),
      ]),
    ).toEqual([
      [
        "2026-11-30",
        [
          ["Form", 2],
          ["Api", 1],
        ],
      ],
      ["2026-11-29", [["Form", 1]]],
    ]);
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

describe("sub-requirements in a plan", () => {
  it("lists them among the tasks in plan order, archived ones left out", () => {
    const at = (day: number) => `2026-11-0${day}T00:00:00.000Z`;
    const cards = [
      card("ship", { parentCardId: id("pay"), createdAt: at(4) }),
      card("refunds", { partOfCardId: id("pay"), createdAt: at(3) }),
      card("old", { partOfCardId: id("pay"), createdAt: at(2), archivedAt: at(5) }),
      card("api", { parentCardId: id("pay"), createdAt: at(1) }),
      card("endpoint", { parentCardId: id("refunds"), createdAt: at(3) }),
      card("other", { createdAt: at(1) }),
    ];
    expect(planRowsOf(cards, id("pay")).map((entry) => entry.key)).toEqual([
      "api",
      "refunds",
      "ship",
    ]);
  });

  it("takes or turns down a plan with every task, sub-requirement and sub-requirement task", () => {
    const drafts = [
      card("ship", { draft: true, parentCardId: id("pay") }),
      card("recon", { draft: true, parentCardId: id("refunds") }),
      card("endpoint", { draft: true, parentCardId: id("refunds") }),
      card("refunds", { draft: true, partOfCardId: id("pay") }),
      card("api", { draft: true, parentCardId: id("pay") }),
      card("elsewhere", { draft: true, parentCardId: id("other") }),
    ];
    expect(planIdsOf(drafts, id("pay"))).toEqual(
      ["api", "refunds", "endpoint", "recon", "ship"].map(id),
    );
  });

  it("keeps a draft sub-requirement inside its requirement's plan", () => {
    const env = (entry: Card) => ({ ...entry, environmentId: "local" });
    const pay = env(card("pay"));
    const refunds = env(card("refunds", { draft: true, partOfCardId: id("pay") }));
    const endpoint = env(card("endpoint", { draft: true, parentCardId: id("refunds") }));
    const plans = draftPlans([pay], [endpoint, refunds]);
    expect(
      plans.map((plan) => [plan.requirement.key, plan.isNew, plan.tasks.map((t) => t.key)]),
    ).toEqual([["pay", false, ["endpoint"]]]);
  });
});

describe("a task's steps", () => {
  it("counts the agent's steps and names the one it is on", () => {
    expect(stepProgress([])).toBeNull();
    expect(
      stepProgress([
        { text: "Read the page", status: "done" },
        { text: "Embed the form", status: "running" },
        { text: "Run tests", status: "pending" },
      ]),
    ).toEqual({ done: 1, total: 3, current: "Embed the form" });
  });

  it("opens every task under way until the user opens or closes one", () => {
    const tasks = [
      card("a", { column: "done" }),
      card("b", { column: "doing" }),
      card("c", { column: "doing" }),
      card("d", { column: "review" }),
    ];
    const [a, b, c] = tasks.map((task) => task.id as string);
    expect([...openTasksOf(tasks, undefined)]).toEqual([b, c]);
    expect([...openTasksOf([card("e")], undefined)]).toEqual([]);
    // Opened from elsewhere, one more joins the ones under way.
    expect([...openTasksOf(tasks, { ids: [a!], toggled: false })]).toEqual([b, c, a]);
    // Once the user toggles in the list, only their own set is open.
    expect([...openTasksOf(tasks, { ids: [c!], toggled: true })]).toEqual([c]);
    expect([...openTasksOf(tasks, { ids: [], toggled: true })]).toEqual([]);
  });

  it("opens or closes only the task clicked", () => {
    expect(toggleOpen(new Set(["b", "c"]), "a")).toEqual(["b", "c", "a"]);
    expect(toggleOpen(new Set(["b", "c"]), "b")).toEqual(["c"]);
    expect(toggleOpen([], "a")).toEqual(["a"]);
  });
});

describe("plan order", () => {
  it("keeps tasks planned together in the order they were planned", () => {
    const at = "2026-11-30T03:00:00.000Z";
    // The board lists newest first: the second of a batch comes before the first.
    const listed = [
      card("then", { parentCardId: id("req"), createdAt: at }),
      card("first", { parentCardId: id("req"), createdAt: at }),
      card("older", { parentCardId: id("req"), createdAt: "2026-11-29T00:00:00.000Z" }),
    ];
    expect(tasksOf(listed, id("req")).map((task) => task.title)).toEqual([
      "older",
      "first",
      "then",
    ]);
  });
});

describe("typed steps", () => {
  it("reads one step a line, what shows it done after a bar, and keeps a step's progress", () => {
    const previous = [{ text: "Open the PR", status: "done" as const, result: "#212" }];
    expect(
      parseStepLines(
        "Open the PR | PR is open\n\n  Wait for CI ｜ CI is green \nOpen the PR\nMerge",
        previous,
      ),
    ).toEqual([
      { text: "Open the PR", status: "done", doneWhen: "PR is open", result: "#212" },
      { text: "Wait for CI", status: "pending", doneWhen: "CI is green" },
      { text: "Merge", status: "pending" },
    ]);
    // Saved as shown, a step whose text has a bar in it stays whole.
    const piped = [{ text: "Run build | tee log", status: "pending" as const }];
    expect(parseStepLines("Run build | tee log", piped)).toEqual(piped);
  });
});

describe("a task's run", () => {
  const idleThread = {
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    interactionMode: "default" as const,
    latestRun: null,
    runtime: {
      status: "idle" as const,
      providerName: "Codex",
      providerInstanceId: ProviderInstanceId.make("codex"),
      activeRunId: null,
      lastError: null,
      updatedAt: "2026-12-01T10:00:00.000Z",
    },
  };
  const working = {
    ...idleThread,
    runtime: {
      ...idleThread.runtime,
      status: "running" as const,
      activeRunId: "run-1" as never,
      activityStartedAt: "2026-12-01T10:00:00.000Z",
    },
  };
  const older = ThreadId.make("thread:older");
  const newest = ThreadId.make("thread:newest");
  const task = card("task", { column: "doing", threadIds: [older, newest] });
  const runWith = (
    shell: ReturnType<Parameters<typeof taskRunOf>[1]>,
    fields: Partial<BoardCard> = {},
  ) =>
    taskRunOf({ ...task, ...fields }, (threadId) =>
      threadId === newest ? shell : { ...idleThread, hasPendingApprovals: true },
    );

  it("reads the newest thread: working since it started, waiting on the user, or idle", () => {
    expect(runWith(working)).toEqual({ kind: "working", since: "2026-12-01T10:00:00.000Z" });
    expect(runWith({ ...idleThread, hasPendingApprovals: true })).toEqual({ kind: "waiting" });
    expect(runWith({ ...idleThread, hasPendingUserInput: true })).toEqual({ kind: "waiting" });
    // A question beats work, as on the sidebar's pill.
    expect(runWith({ ...working, hasPendingUserInput: true })).toEqual({ kind: "waiting" });
    expect(runWith(idleThread)).toEqual({ kind: "idle" });
    expect(runWith(undefined)).toEqual({ kind: "idle" });
  });

  it("runs only for a task under way, review included", () => {
    expect(runWith(working, { column: "review" }).kind).toBe("working");
    expect(runWith(working, { column: "todo" }).kind).toBe("idle");
    expect(runWith(working, { column: "done" }).kind).toBe("idle");
    expect(runWith(working, { threadIds: [] }).kind).toBe("idle");
  });

  it("shows how long it has run as a clock", () => {
    expect(elapsedClock(192_000)).toBe("3:12");
    expect(elapsedClock(5_400)).toBe("0:05");
    expect(elapsedClock(3_725_000)).toBe("1:02:05");
    expect(elapsedClock(-1_000)).toBe("0:00");
  });
});
