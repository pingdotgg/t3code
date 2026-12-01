import {
  type BoardCard,
  type BoardCardId,
  type BoardDecision,
  type BoardDecisionEntry,
  blockerHolds,
  blockersOf,
  boardTaskPrompt,
  type BoardTaskStep,
  MAX_TASK_STEPS,
} from "@t3tools/contracts";

import { resolveThreadStatusPill, resolveWorkingStartedAt } from "../Sidebar.logic";
import { daysUntil } from "./board.logic";

/** What a thread on a card is doing, as the board reads it. */
export type ThreadActivity = "working" | "waiting" | "idle";

type TaskCard = Pick<
  BoardCard,
  "id" | "column" | "parentCardId" | "blockedBy" | "archivedAt" | "executor" | "threadIds"
>;

/** What a card needs for others to tell whether it still holds them back. */
type BlockerCard = Pick<
  BoardCard,
  "id" | "column" | "archivedAt" | "parentCardId" | "draft" | "blockedBy"
>;

/**
 * Where a card stands. done and doing follow its column (review counts as doing: someone still
 * has to act). A card not started is ready once everything it waits on is done, else waiting.
 */
export type TaskState = "done" | "doing" | "ready" | "waiting";

export function taskState(card: TaskCard, byId: ReadonlyMap<BoardCardId, BlockerCard>): TaskState {
  if (card.column === "done") return "done";
  if (card.column === "doing" || card.column === "review") return "doing";
  // A blocker deleted or archived no longer holds the card back; another requirement holds it
  // until all its tasks are done. A task also waits on what its requirement waits on.
  const blocked = blockersOf(card, byId).some((id) => blockerHolds(byId.get(id), byId.values()));
  return blocked ? "waiting" : "ready";
}

/** A requirement's live tasks, oldest first, which is the order they were planned in. */
export function tasksOf<T extends Pick<BoardCard, "parentCardId" | "archivedAt" | "createdAt">>(
  cards: ReadonlyArray<T>,
  parentId: BoardCardId,
): Array<T> {
  return inPlanOrder(
    cards.filter((card) => card.parentCardId === parentId && card.archivedAt === null),
  );
}

/**
 * A requirement's work in plan order: its live tasks, and the sub-requirements that are part of
 * it, each a row of its own.
 */
export function planRowsOf<
  T extends Pick<BoardCard, "parentCardId" | "partOfCardId" | "archivedAt" | "createdAt">,
>(cards: ReadonlyArray<T>, requirementId: BoardCardId): Array<T> {
  return inPlanOrder(
    cards.filter(
      (card) =>
        card.archivedAt === null &&
        (card.parentCardId === requirementId ||
          (card.parentCardId === null && card.partOfCardId === requirementId)),
    ),
  );
}

/** A row of a requirement's plan that is a sub-requirement rather than one of its tasks. */
export const isSubRequirement = (card: Pick<BoardCard, "parentCardId" | "partOfCardId">) =>
  card.parentCardId === null && card.partOfCardId !== null;

/**
 * Everything a plan waiting for the user holds, in plan order: the requirement's draft tasks, its
 * draft sub-requirements and their draft tasks. Taking or turning down the plan names them all.
 */
export function planIdsOf<
  T extends Pick<BoardCard, "id" | "parentCardId" | "partOfCardId" | "archivedAt" | "createdAt">,
>(drafts: ReadonlyArray<T>, requirementId: BoardCardId): Array<BoardCardId> {
  return planRowsOf(drafts, requirementId).flatMap((row) =>
    isSubRequirement(row) ? [row.id, ...tasksOf(drafts, row.id).map((task) => task.id)] : [row.id],
  );
}

/**
 * Oldest first. Tasks planned together share one time, and the board lists newest first, so
 * the list is turned around before sorting to keep them in the order they were planned.
 */
function inPlanOrder<T extends Pick<BoardCard, "createdAt">>(cards: ReadonlyArray<T>): Array<T> {
  return cards.toReversed().toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export interface RequirementProgress {
  readonly done: number;
  readonly doing: number;
  readonly ready: number;
  readonly waiting: number;
  readonly total: number;
}

export function requirementProgress(
  tasks: ReadonlyArray<TaskCard>,
  byId: ReadonlyMap<BoardCardId, BlockerCard>,
): RequirementProgress {
  const counts = { done: 0, doing: 0, ready: 0, waiting: 0 };
  for (const task of tasks) counts[taskState(task, byId)] += 1;
  return { ...counts, total: tasks.length };
}

/** Who finished a card, for the week's count: the user, or an agent in a thread. */
export function finishedBy(
  card: Pick<BoardCard, "executor" | "threadIds" | "parentCardId">,
): "agent" | "user" {
  if (card.executor === "human") return "user";
  // A plain card is the user's unless a thread worked on it.
  if (card.parentCardId === null && card.threadIds.length === 0) return "user";
  return "agent";
}

export type TodayAction = "review" | "answer" | "do" | "start" | "continue";

export interface TodayItem<T> {
  readonly card: T;
  readonly action: TodayAction;
  /** Why it sits where it does; the view words it. */
  readonly reason:
    | { readonly kind: "overdue"; readonly days: number }
    | { readonly kind: "dueSoon"; readonly days: number }
    | { readonly kind: "unblocked" }
    | { readonly kind: "stopped" }
    | { readonly kind: "asking" }
    | { readonly kind: "none" }
    /** The day's brief: a model's one line on why now. */
    | { readonly kind: "brief"; readonly text: string };
}

/** At most this many: a list for the morning, not the backlog. */
const TODAY_LIMIT = 5;

type TodayCard = TaskCard &
  BlockerCard &
  Pick<BoardCard, "dueDate" | "createdAt" | "title"> & { readonly key: string };

/**
 * Today's list, in the order to work it: what waits on the user (cards to check, questions to
 * answer, their own tasks), then the agent tasks that can start, soonest due first. A task without
 * a due date takes its requirement's.
 */
export function planToday<T extends TodayCard>(input: {
  readonly cards: ReadonlyArray<T>;
  /** The whole board, for blockers outside `cards`; `cards` when absent. */
  readonly context?: ReadonlyArray<T>;
  readonly today: string;
  readonly threadActivity: (card: T) => ReadonlyArray<ThreadActivity>;
}): {
  readonly items: Array<TodayItem<T>>;
  readonly more: Array<T>;
  /** Everything that could be on the list, in the board's order, for the day's brief to pick from. */
  readonly candidates: Array<TodayItem<T>>;
} {
  const { cards, today } = input;
  const byId = new Map((input.context ?? cards).map((card) => [card.id, card]));
  const live = cards.filter((card) => card.archivedAt === null);
  const hasTasks = new Set(
    live.flatMap((card) => (card.parentCardId === null ? [] : [card.parentCardId])),
  );
  const dueOf = (card: T) =>
    card.dueDate ??
    (card.parentCardId === null ? null : (byId.get(card.parentCardId)?.dueDate ?? null));
  const dueReason = (card: T): TodayItem<T>["reason"] | null => {
    const due = dueOf(card);
    if (due === null) return null;
    const days = daysUntil(due, today);
    if (days < 0) return { kind: "overdue", days: -days };
    if (days <= 2) return { kind: "dueSoon", days };
    return null;
  };
  const byDue = (a: T, b: T) => {
    const da = dueOf(a);
    const db = dueOf(b);
    if (da !== db) {
      if (da === null) return 1;
      if (db === null) return -1;
      return da.localeCompare(db);
    }
    return a.createdAt.localeCompare(b.createdAt);
  };

  const review: Array<TodayItem<T>> = [];
  const answer: Array<TodayItem<T>> = [];
  const own: Array<TodayItem<T>> = [];
  const start: Array<TodayItem<T>> = [];
  const more: Array<T> = [];

  for (const card of live.toSorted(byDue)) {
    const activities = input.threadActivity(card);
    const state = taskState(card, byId);
    if (card.column === "review") {
      review.push({ card, action: "review", reason: dueReason(card) ?? { kind: "stopped" } });
    } else if (
      card.column === "doing" &&
      activities.includes("waiting") &&
      !activities.includes("working")
    ) {
      answer.push({ card, action: "answer", reason: { kind: "asking" } });
    } else if (state === "ready" && !hasTasks.has(card.id)) {
      const unblocked = blockersOf(card, byId).length > 0;
      const reason =
        dueReason(card) ?? (unblocked ? { kind: "unblocked" as const } : { kind: "none" as const });
      if (card.executor === "human") {
        own.push({ card, action: "do", reason });
      } else if (card.parentCardId !== null || card.threadIds.length > 0) {
        // Tasks wait for an agent; a plain card already in a thread is picked up there.
        start.push({ card, action: card.threadIds.length > 0 ? "continue" : "start", reason });
      } else if (dueReason(card) !== null) {
        own.push({ card, action: "do", reason });
      }
    }
  }

  const ordered = [...review, ...answer, ...own, ...start];
  // Ready work with no date and no upstream just finished can wait behind the rest.
  const urgent = ordered.filter(
    (item) => item.reason.kind !== "none" || item.action === "review" || item.action === "answer",
  );
  const calm = ordered.filter((item) => !urgent.includes(item));
  const candidates = [...urgent, ...calm];
  const items = candidates.slice(0, TODAY_LIMIT);
  for (const item of candidates.slice(TODAY_LIMIT)) more.push(item.card);
  return { items, more, candidates };
}

/** The keys listed today, in order, with the action each was listed for. */
export interface TodayMemory {
  readonly day: string;
  readonly keys: ReadonlyArray<string>;
  readonly actions: Readonly<Record<string, TodayAction>>;
}

export interface TodayEntry<T> {
  readonly item: TodayItem<T>;
  readonly handled: boolean;
}

/**
 * Keeps the list the day started with: an item handled since stays in its place, ticked off, and
 * new work joins at the end. A new day starts a new list.
 */
export function mergeTodayList<T extends { readonly key: string }>(
  memory: TodayMemory | null,
  today: string,
  current: ReadonlyArray<TodayItem<T>>,
  cardByKey: (key: string) => T | undefined,
): { readonly entries: Array<TodayEntry<T>>; readonly memory: TodayMemory } {
  const kept =
    memory !== null && memory.day === today ? memory : { day: today, keys: [], actions: {} };
  const currentByKey = new Map(current.map((item) => [item.card.key, item]));
  const entries: Array<TodayEntry<T>> = [];
  const keys: Array<string> = [];
  const actions: Record<string, TodayAction> = {};
  for (const key of kept.keys) {
    const live = currentByKey.get(key);
    const card = live?.card ?? cardByKey(key);
    const action = live?.action ?? kept.actions[key];
    if (card === undefined || action === undefined) continue;
    entries.push(
      live
        ? { item: live, handled: false }
        : { item: { card, action, reason: { kind: "none" } }, handled: true },
    );
    keys.push(key);
    actions[key] = action;
  }
  for (const item of current) {
    if (keys.includes(item.card.key)) continue;
    entries.push({ item, handled: false });
    keys.push(item.card.key);
    actions[item.card.key] = item.action;
  }
  return { entries, memory: { day: today, keys, actions } };
}

/** Cards finished on each of the last seven days, today last, split by who finished them. */
export function lastSevenDays(
  cards: ReadonlyArray<
    Pick<
      BoardCard,
      "completedAt" | "column" | "executor" | "threadIds" | "parentCardId" | "archivedAt"
    >
  >,
  dayOf: (iso: string) => string,
  days: ReadonlyArray<string>,
): Array<{ readonly day: string; readonly agent: number; readonly user: number }> {
  const counts = new Map(days.map((day) => [day, { agent: 0, user: 0 }]));
  for (const card of cards) {
    if (card.column !== "done" || card.completedAt === null) continue;
    const entry = counts.get(dayOf(card.completedAt));
    if (entry) entry[finishedBy(card)] += 1;
  }
  return days.map((day) => ({ day, ...(counts.get(day) ?? { agent: 0, user: 0 }) }));
}

/** Top-level cards due within a week or already late, not done, soonest first. */
export function upcomingDue<
  T extends Pick<BoardCard, "dueDate" | "column" | "parentCardId" | "archivedAt">,
>(cards: ReadonlyArray<T>, today: string, withinDays = 7): Array<T> {
  return cards
    .filter(
      (card) =>
        card.parentCardId === null &&
        card.archivedAt === null &&
        card.column !== "done" &&
        card.dueDate !== null &&
        daysUntil(card.dueDate, today) <= withinDays,
    )
    .toSorted((a, b) => (a.dueDate ?? "").localeCompare(b.dueDate ?? ""));
}

/**
 * The first message for a task's thread. The tasks it waited on lend their one-line summaries;
 * the server's own launches add their decisions too. When later tasks wait on this one and start
 * in worktrees of their own, they only see what it commits, so it is asked to commit.
 */
export function taskPrompt(
  task: Pick<BoardCard, "id" | "title" | "details" | "acceptance" | "blockedBy">,
  requirement: Pick<BoardCard, "title" | "taskWorkspace"> | null,
  siblings: ReadonlyArray<
    Pick<BoardCard, "id" | "title" | "summaryHeadline" | "blockedBy" | "archivedAt">
  >,
): string {
  const downstream = siblings.some(
    (card) => card.archivedAt === null && card.blockedBy.includes(task.id),
  );
  return boardTaskPrompt(
    task,
    requirement,
    siblings
      .filter((card) => task.blockedBy.includes(card.id))
      .map((card) => ({ title: card.title, headline: card.summaryHeadline })),
    { commitFirst: requirement?.taskWorkspace === "worktree" && downstream },
  );
}

/** How far an agent is through its steps for a task, and the step it is on; null without steps. */
/**
 * Steps typed one per line, "what to do | what shows it is done". A step kept by name keeps how
 * far it got and what came of it.
 */
/** How a step reads as a line to edit. */
export const stepLine = (step: BoardTaskStep) =>
  step.doneWhen === undefined ? step.text : `${step.text} | ${step.doneWhen}`;

export function parseStepLines(
  text: string,
  previous: ReadonlyArray<BoardTaskStep>,
): Array<BoardTaskStep> {
  const steps: Array<BoardTaskStep> = [];
  // A line left as it was shown is that step, even when its own text has a bar in it.
  const shown = new Map(previous.map((step) => [stepLine(step), step]));
  for (const line of text.split("\n")) {
    const same = shown.get(line.trim());
    if (same !== undefined) {
      if (!steps.some((step) => step.text === same.text)) steps.push(same);
      if (steps.length === MAX_TASK_STEPS) break;
      continue;
    }
    const [head = "", ...rest] = line.split(/[|｜]/);
    const name = head.trim().slice(0, 200).trim();
    if (name.length === 0 || steps.some((step) => step.text === name)) continue;
    const doneWhen = rest.join("|").trim().slice(0, 200).trim();
    const before = previous.find((step) => step.text === name);
    steps.push({
      text: name,
      status: before?.status ?? "pending",
      ...(doneWhen.length > 0 ? { doneWhen } : {}),
      ...(before?.result === undefined ? {} : { result: before.result }),
    });
    if (steps.length === MAX_TASK_STEPS) break;
  }
  return steps;
}

export function stepProgress(steps: ReadonlyArray<BoardTaskStep>): {
  readonly done: number;
  readonly total: number;
  readonly current: string | null;
} | null {
  if (steps.length === 0) return null;
  return {
    done: steps.filter((step) => step.status === "done").length,
    total: steps.length,
    current: steps.find((step) => step.status === "running")?.text ?? null,
  };
}

/** The tasks open in a requirement's list, as the user left them. */
export interface OpenTasks {
  readonly ids: ReadonlyArray<string>;
  /** The user opened or closed one in the list: from then on only `ids` are open. */
  readonly toggled: boolean;
}

/**
 * The tasks a requirement's list shows open: the ones the user opened, and until they open or
 * close one in the list, every task under way too.
 */
export function openTasksOf(
  tasks: ReadonlyArray<Pick<BoardCard, "id" | "column">>,
  chosen: OpenTasks | undefined,
): ReadonlySet<string> {
  if (chosen?.toggled === true) return new Set(chosen.ids);
  const doing = tasks.filter((task) => task.column === "doing").map((task) => task.id as string);
  return new Set([...doing, ...(chosen?.ids ?? [])]);
}

/** The open tasks after a click on one: it opens or closes, and the others stay as they were. */
export function toggleOpen(open: Iterable<string>, id: string): Array<string> {
  const ids = [...open];
  return ids.includes(id) ? ids.filter((entry) => entry !== id) : [...ids, id];
}

/**
 * How a task under way is going, read from its newest thread the way the sidebar reads a thread:
 * an agent at work since a time (null when unknown), the thread waiting on the user's approval or
 * answer, or neither.
 */
export type TaskRun =
  | { readonly kind: "working"; readonly since: string | null }
  | { readonly kind: "waiting" }
  | { readonly kind: "idle" };

type RunShell = Parameters<typeof resolveThreadStatusPill>[0]["thread"] &
  Parameters<typeof resolveWorkingStartedAt>[0];

const IDLE_RUN: TaskRun = { kind: "idle" };

export function taskRunOf(
  task: Pick<BoardCard, "column" | "threadIds">,
  shellOf: (threadId: BoardCard["threadIds"][number]) => RunShell | null | undefined,
): TaskRun {
  // Review counts as under way: its thread may be the one asking the user.
  if (task.column !== "doing" && task.column !== "review") return IDLE_RUN;
  const newest = task.threadIds.at(-1);
  const shell = newest === undefined ? null : (shellOf(newest) ?? null);
  if (shell === null) return IDLE_RUN;
  // The status pill puts these ahead of everything else; nothing below them waits on the user.
  if (
    shell.hasPendingApprovals ||
    shell.hasPendingUserInput ||
    (shell.pendingSubagentRequest ?? null) !== null
  ) {
    return { kind: "waiting" };
  }
  if (resolveThreadStatusPill({ thread: shell })?.pulse === true) {
    return { kind: "working", since: resolveWorkingStartedAt(shell) };
  }
  return IDLE_RUN;
}

/** How long something has run, as a clock reads: "3:12", or "1:02:05" past an hour. */
export function elapsedClock(ms: number): string {
  const seconds = Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 1000)) : 0;
  const two = (value: number) => String(value).padStart(2, "0");
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  return hours > 0
    ? `${hours}:${two(minutes)}:${two(seconds % 60)}`
    : `${minutes}:${two(seconds % 60)}`;
}

/** "Decision — reason" per line; a line without a dash is a decision with no reason given. */
export function parseDecisionLines(text: string): Array<BoardDecision> {
  return text
    .split("\n")
    .map((line) => line.trim().replace(/^[-*]\s+/, ""))
    .filter((line) => line.length > 0)
    .slice(0, 50)
    .map((line) => {
      const match = /^(.*?)\s+(?:—|–|--|-)\s+(.*)$/.exec(line);
      const decision = (match?.[1] ?? line).slice(0, 500);
      return {
        decision: decision as BoardDecision["decision"],
        reason: (match?.[2] ?? "").slice(0, 2000),
      };
    });
}

/** A decision with the card it was made on and that card's requirement, for the decisions view. */
export interface DecisionRow<T> {
  readonly entry: BoardDecisionEntry;
  readonly card: T;
  readonly requirement: T | null;
}

/**
 * Decisions by the day they were made, and within a day by the card they were made on, so a card
 * that decided several things is named once. Keeps the rows' order.
 */
export function groupDecisions<T extends Pick<BoardCard, "id">>(
  rows: ReadonlyArray<DecisionRow<T>>,
  dayOf: (iso: string) => string,
): Array<{
  readonly day: string;
  readonly sources: Array<{
    readonly card: T;
    readonly requirement: T | null;
    readonly rows: Array<DecisionRow<T>>;
  }>;
}> {
  const days: Array<{
    day: string;
    sources: Array<{ card: T; requirement: T | null; rows: Array<DecisionRow<T>> }>;
  }> = [];
  for (const row of rows) {
    const day = dayOf(row.entry.createdAt);
    let group = days.at(-1);
    if (group === undefined || group.day !== day) {
      group = { day, sources: [] };
      days.push(group);
    }
    const source = group.sources.at(-1);
    if (source !== undefined && source.card.id === row.card.id) source.rows.push(row);
    else group.sources.push({ card: row.card, requirement: row.requirement, rows: [row] });
  }
  return days;
}

/**
 * The decisions on cards the view shows, newest first, matching every word of the query in the
 * decision, its reason, or the card and requirement titles. Decisions on cards it hides drop out.
 */
export function matchDecisions<T extends Pick<BoardCard, "id" | "title" | "parentCardId">>(
  entries: ReadonlyArray<BoardDecisionEntry>,
  cards: ReadonlyArray<T>,
  query: string,
): Array<DecisionRow<T>> {
  const byId = new Map(cards.map((card) => [card.id, card]));
  const words = query
    .toLocaleLowerCase()
    .split(/\s+/)
    .filter((word) => word.length > 0);
  return entries.flatMap((entry) => {
    const card = byId.get(entry.cardId);
    if (card === undefined) return [];
    const requirement = card.parentCardId === null ? null : (byId.get(card.parentCardId) ?? null);
    const haystack = [entry.decision, entry.reason, card.title, requirement?.title ?? ""]
      .join("\n")
      .toLocaleLowerCase();
    return words.every((word) => haystack.includes(word)) ? [{ entry, card, requirement }] : [];
  });
}

/** A document's place on the server's machine, in that machine's own path style. */
export function joinDocPath(docsDir: string, docPath: string): string {
  const windows = /^[A-Za-z]:[\\/]/.test(docsDir) || docsDir.startsWith("\\\\");
  const separator = windows ? "\\" : "/";
  const base = docsDir.replace(/[\\/]+$/, "");
  return `${base}${separator}${docPath.split("/").join(separator)}`;
}

/** What the board tells the day's brief about a candidate, in a few plain words. */
export function briefHint(reason: TodayItem<unknown>["reason"]): string {
  switch (reason.kind) {
    case "overdue":
      return `${reason.days} days overdue`;
    case "dueSoon":
      return reason.days === 0 ? "due today" : `due in ${reason.days} days`;
    case "unblocked":
      return "what it waited on just finished";
    case "stopped":
      return "an agent stopped and waits for a check";
    case "asking":
      return "an agent asked a question";
    default:
      return "";
  }
}

/**
 * Today's list as the brief ordered it: its picks that are still on offer, each with its reason,
 * and the rest behind them. Without a brief the board's own order stands.
 */
export function applyBrief<T extends Pick<BoardCard, "id">>(
  plan: {
    readonly items: ReadonlyArray<TodayItem<T>>;
    readonly candidates: ReadonlyArray<TodayItem<T>>;
  },
  brief: {
    readonly items: ReadonlyArray<{ readonly cardId: string; readonly reason: string }>;
  } | null,
): { readonly items: Array<TodayItem<T>>; readonly more: Array<T> } {
  if (brief === null || brief.items.length === 0) {
    return {
      items: [...plan.items],
      more: plan.candidates.slice(plan.items.length).map((item) => item.card),
    };
  }
  const byId = new Map(plan.candidates.map((item) => [item.card.id as string, item]));
  const items: Array<TodayItem<T>> = [];
  for (const pick of brief.items) {
    const item = byId.get(pick.cardId);
    if (item === undefined || items.some((entry) => entry.card.id === item.card.id)) continue;
    items.push(
      pick.reason.trim().length === 0
        ? item
        : { ...item, reason: { kind: "brief", text: pick.reason } },
    );
  }
  // What the brief left out, or did not know of yet, waits behind its picks.
  const more = plan.candidates
    .filter((item) => !items.some((entry) => entry.card.id === item.card.id))
    .map((item) => item.card);
  return { items: items.slice(0, TODAY_LIMIT), more };
}

/**
 * Proposed plans, one per requirement: a draft requirement with its tasks, or a card on the
 * board with draft tasks or sub-requirements proposed under it. A draft sub-requirement is part of
 * its requirement's plan, not one of its own. Tasks in plan order, a sub-requirement's included.
 */
export function draftPlans<
  T extends Pick<
    BoardCard,
    "id" | "parentCardId" | "partOfCardId" | "archivedAt" | "createdAt" | "draft"
  > & {
    readonly environmentId: string;
  },
>(
  cards: ReadonlyArray<T>,
  drafts: ReadonlyArray<T>,
): Array<{ readonly requirement: T; readonly tasks: Array<T>; readonly isNew: boolean }> {
  const same = (a: T, b: T) => a.environmentId === b.environmentId;
  const heads = [
    ...drafts.filter((card) => card.parentCardId === null && card.partOfCardId === null),
    ...cards.filter((card) =>
      drafts.some(
        (draft) =>
          same(draft, card) && (draft.parentCardId === card.id || draft.partOfCardId === card.id),
      ),
    ),
  ];
  return heads
    .flatMap((requirement) => {
      const own = drafts.filter((draft) => same(draft, requirement));
      const ids = planIdsOf(own, requirement.id);
      if (ids.length === 0 && !requirement.draft) return [];
      const tasks = ids.flatMap(
        (id) => own.find((draft) => draft.id === id && draft.parentCardId !== null) ?? [],
      );
      return [{ requirement, isNew: requirement.draft, tasks }];
    })
    .toSorted((a, b) => b.requirement.createdAt.localeCompare(a.requirement.createdAt));
}
