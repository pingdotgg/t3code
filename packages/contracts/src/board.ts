import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  BoardCardId,
  ForwardCompatibleArray,
  IsoDateTime,
  ProjectId,
  ThreadId,
  ThreadSideTaskId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

/**
 * todo: not started. doing: someone (the user or an agent) is on it. review: an agent stopped and
 * waits for the user, or the user parked it there. done: the user called it finished.
 */
export const BOARD_COLUMNS = ["todo", "doing", "review", "done"] as const;
export const BoardColumn = Schema.Literals(BOARD_COLUMNS);
export type BoardColumn = typeof BoardColumn.Type;

export const BoardCardTitle = TrimmedNonEmptyString.check(Schema.isMaxLength(200));
/** Markdown; "- [ ]" lines are a checklist the card counts. */
export const BoardCardDetails = Schema.String.check(Schema.isMaxLength(50_000));
/** A calendar day in the user's own time zone, so the shown date never shifts. */
export const BoardDueDate = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));
export type BoardDueDate = typeof BoardDueDate.Type;

/** Who does a task: an agent in a thread, or the user. */
const BOARD_EXECUTORS = ["agent", "human"] as const;
export const BoardExecutor = Schema.Literals(BOARD_EXECUTORS);
export type BoardExecutor = typeof BoardExecutor.Type;

/**
 * Where a requirement's auto-started tasks work. worktree: each starts a new worktree from the
 * branch of the task it waited on, so tasks running at once never share files. shared: each works
 * in the checkout of the requirement's latest thread.
 */
const BOARD_TASK_WORKSPACES = ["worktree", "shared"] as const;
export const BoardTaskWorkspace = Schema.Literals(BOARD_TASK_WORKSPACES);
export type BoardTaskWorkspace = typeof BoardTaskWorkspace.Type;

/** How a module's requirements usually split; the board offers it as a starting plan. */
export const BOARD_MODULE_TEMPLATES = ["dev", "research", "learning", "general"] as const;
export const BoardModuleTemplate = Schema.Literals(BOARD_MODULE_TEMPLATES);
export type BoardModuleTemplate = typeof BoardModuleTemplate.Type;

export const BoardModuleId = TrimmedNonEmptyString.check(Schema.isMaxLength(100));
export type BoardModuleId = typeof BoardModuleId.Type;
export const BoardModuleName = TrimmedNonEmptyString.check(Schema.isMaxLength(80));

/** A group of cards: a product area, a subject being learned, a line of research. */
export const BoardModule = Schema.Struct({
  id: BoardModuleId,
  name: Schema.String,
  /** A project icon color name, or null for the default. */
  color: Schema.NullOr(Schema.String),
  template: BoardModuleTemplate,
  sortOrder: Schema.NullOr(Schema.Finite),
  createdAt: IsoDateTime,
  archivedAt: Schema.NullOr(IsoDateTime),
});
export type BoardModule = typeof BoardModule.Type;

/** Markdown: what "done" means for a task. */
export const BoardCardAcceptance = Schema.String.check(Schema.isMaxLength(10_000));

/** A card's dependencies stay this short; a longer list is a sign the work wants splitting. */
const MAX_BLOCKERS = 50;

/**
 * One step of the agent's own plan for a task, kept on the task so the board shows how far the
 * work is. Steps are not cards: they are not started, waited on or summarized on their own.
 */
export const BoardTaskStep = Schema.Struct({
  text: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  status: Schema.Literals(["pending", "running", "done"]),
  /** What shows the step is done, set when it is planned: "CI is green". */
  doneWhen: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  /** What came of it, noted when it is done: a PR number, a version. */
  result: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
});
export type BoardTaskStep = typeof BoardTaskStep.Type;
export const MAX_TASK_STEPS = 30;
/** The most tasks one plan proposes, and so the most a confirm names. */
const MAX_PLAN_TASKS = 50;

/**
 * A note on the board. Threads are optional attachments; a thread sits on at most one card.
 *
 * Cards nest one level: a requirement is a top-level card with tasks under it (`parentCardId`).
 * The task fields decode to defaults so a client reads an older server's cards as plain cards.
 */
export const BoardCard = Schema.Struct({
  id: BoardCardId,
  title: BoardCardTitle,
  details: BoardCardDetails,
  column: BoardColumn,
  projectId: Schema.NullOr(ProjectId),
  dueDate: Schema.NullOr(BoardDueDate),
  pinned: Schema.Boolean,
  /** The user's place for it in its column; null keeps the default order. */
  sortOrder: Schema.NullOr(Schema.Finite),
  /** Attached threads, oldest attachment first. */
  threadIds: Schema.Array(ThreadId),
  /** The agent suggestion this card was taken from. */
  sideTaskId: Schema.NullOr(ThreadSideTaskId),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  completedAt: Schema.NullOr(IsoDateTime),
  archivedAt: Schema.NullOr(IsoDateTime),
  /** The requirement this task belongs to; null for a top-level card. */
  parentCardId: Schema.NullOr(BoardCardId).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  executor: BoardExecutor.pipe(Schema.withDecodingDefaultKey(Effect.succeed("agent" as const))),
  acceptance: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed(""))),
  /** Cards that must be done before this one can start. */
  blockedBy: Schema.Array(BoardCardId).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  /** The newest summary's one line; the summaries themselves come from `board.cardSummaries`. */
  summaryHeadline: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  /** A requirement's switch: agent tasks start on their own once what they wait on is done. */
  autoAdvance: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  /** Where a requirement's auto-started tasks work: a new worktree each, or the shared checkout. */
  taskWorkspace: BoardTaskWorkspace.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("worktree" as const)),
  ),
  /**
   * The card's file in the document library, relative to `docsDir`: a requirement's folder, or a
   * task's or lone card's Markdown file. Null until the card has one.
   */
  docPath: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  /** The planned first day, for the timeline; the last is `dueDate`. */
  startDate: Schema.NullOr(BoardDueDate).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  /** When the card first went to doing: when work on it actually began. */
  startedAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  /**
   * Part of a plan an agent proposed that the user has not confirmed: kept off the columns and
   * lists, and never started, until `plan.confirm`.
   */
  draft: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  /** A top-level card's module; a task belongs to its requirement's. */
  moduleId: Schema.NullOr(BoardModuleId).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  /** The task being worked on when this one was found. */
  originCardId: Schema.NullOr(BoardCardId).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  /** An agent added it; until it is started, the user can take it back. */
  addedByAgent: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  /** The agent's steps for this task, in order, as it last reported them. */
  steps: Schema.Array(BoardTaskStep).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  /**
   * A requirement's own thread: its agent tasks are done there one after another. Null until a
   * thread plans or starts its work.
   */
  homeThreadId: Schema.NullOr(ThreadId).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  /**
   * The requirement this one is a part of: a sub-requirement, worked in its own thread, that
   * tasks of that requirement wait on.
   */
  partOfCardId: Schema.NullOr(BoardCardId).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  /**
   * Threads that worked on it and moved on to another card, such as a requirement's thread on
   * its next task. Oldest first.
   */
  pastThreadIds: Schema.Array(ThreadId).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
});
export type BoardCard = typeof BoardCard.Type;

export const BoardDecision = Schema.Struct({
  decision: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
  reason: Schema.String.check(Schema.isMaxLength(2_000)),
});
export type BoardDecision = typeof BoardDecision.Type;

/** A file the work produced. `doc`: a document (a design, a report) worth keeping a copy of. */
export const BoardSummaryOutputInput = Schema.Struct({
  path: TrimmedNonEmptyString.check(Schema.isMaxLength(1_000)),
  title: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
  doc: Schema.optional(Schema.Boolean),
});
export type BoardSummaryOutputInput = typeof BoardSummaryOutputInput.Type;

/** An output as kept: where it was found, and whether it was there when the card was finished. */
export const BoardSummaryOutput = Schema.Struct({
  path: Schema.String,
  title: Schema.String,
  doc: Schema.Boolean,
  exists: Schema.Boolean,
});
export type BoardSummaryOutput = typeof BoardSummaryOutput.Type;

/** What the system saw when the card was finished; never written by the agent. */
export const BoardSummaryFacts = Schema.Struct({
  branch: Schema.NullOr(Schema.String),
  /** Short commit ids made on the branch since the work began, newest first. */
  commits: Schema.Array(Schema.String),
  diffStat: Schema.NullOr(
    Schema.Struct({ files: Schema.Number, added: Schema.Number, removed: Schema.Number }),
  ),
  pullRequests: Schema.Array(
    Schema.Struct({
      number: Schema.Number,
      url: Schema.String,
      state: Schema.NullOr(Schema.String),
    }),
  ),
  /** From when work began to when it was finished. */
  durationMs: Schema.NullOr(Schema.Number),
});
export type BoardSummaryFacts = typeof BoardSummaryFacts.Type;

/** What finishing a card leaves behind, so the reasoning can be found again later. */
export const BoardSummaryInput = Schema.Struct({
  headline: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  did: Schema.String.check(Schema.isMaxLength(20_000)),
  decisions: Schema.optional(Schema.Array(BoardDecision).check(Schema.isMaxLength(50))),
  /** Approaches tried or weighed and dropped. */
  rejected: Schema.optional(Schema.String.check(Schema.isMaxLength(10_000))),
  openItems: Schema.optional(Schema.String.check(Schema.isMaxLength(10_000))),
  outputs: Schema.optional(Schema.Array(BoardSummaryOutputInput).check(Schema.isMaxLength(50))),
});
export type BoardSummaryInput = typeof BoardSummaryInput.Type;

const BOARD_SUMMARY_AUTHORS = ["agent", "user", "system"] as const;
export const BoardSummaryAuthor = Schema.Literals(BOARD_SUMMARY_AUTHORS);
export type BoardSummaryAuthor = typeof BoardSummaryAuthor.Type;

export const BoardCardSummary = Schema.Struct({
  summaryId: TrimmedNonEmptyString,
  cardId: BoardCardId,
  kind: Schema.Literals(["task", "requirement"]),
  author: BoardSummaryAuthor,
  threadId: Schema.NullOr(ThreadId),
  headline: Schema.String,
  did: Schema.String,
  decisions: Schema.Array(BoardDecision),
  rejected: Schema.String,
  openItems: Schema.String,
  outputs: Schema.Array(BoardSummaryOutput).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  facts: Schema.NullOr(BoardSummaryFacts).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  createdAt: IsoDateTime,
});
export type BoardCardSummary = typeof BoardCardSummary.Type;

export const BoardCardSummariesInput = Schema.Struct({ cardId: BoardCardId });
export type BoardCardSummariesInput = typeof BoardCardSummariesInput.Type;

/** A card's summaries, newest first. A requirement also gets its tasks' newest ones. */
export const BoardCardSummariesResult = Schema.Struct({
  summaries: ForwardCompatibleArray(BoardCardSummary),
});
export type BoardCardSummariesResult = typeof BoardCardSummariesResult.Type;

/** What a day's list asks of the user, or of an agent, about a card. */
export const BOARD_BRIEF_ACTIONS = ["review", "answer", "do", "start", "continue"] as const;
export const BoardBriefAction = Schema.Literals(BOARD_BRIEF_ACTIONS);
export type BoardBriefAction = typeof BoardBriefAction.Type;

/** A card the board thinks could be on today's list, and why, worked out on the client. */
export const BoardBriefCandidate = Schema.Struct({
  cardId: BoardCardId,
  action: BoardBriefAction,
  /** The board's own reason, e.g. "2 days overdue"; the model words its own. */
  hint: Schema.String.check(Schema.isMaxLength(200)),
});
export type BoardBriefCandidate = typeof BoardBriefCandidate.Type;

export const BoardBriefInput = Schema.Struct({
  day: BoardDueDate,
  /** The language the reasons are written in. */
  locale: Schema.String.check(Schema.isMaxLength(35)),
  candidates: Schema.Array(BoardBriefCandidate).check(Schema.isMaxLength(30)),
  /** Write a new one even if the last is recent. */
  refresh: Schema.optional(Schema.Boolean),
});
export type BoardBriefInput = typeof BoardBriefInput.Type;

export const BoardBriefItem = Schema.Struct({
  cardId: BoardCardId,
  action: BoardBriefAction,
  reason: Schema.String,
});
export type BoardBriefItem = typeof BoardBriefItem.Type;

/** The day's list as a model ordered it: a handful of cards, each with why it is there. */
export const BoardBrief = Schema.Struct({
  day: BoardDueDate,
  items: Schema.Array(BoardBriefItem),
  /** One closing line about what can wait; may be empty. */
  note: Schema.String,
  generatedAt: IsoDateTime,
});
export type BoardBrief = typeof BoardBrief.Type;

export const BoardBriefResult = Schema.Struct({
  brief: Schema.NullOr(BoardBrief),
  /** Why no brief could be written; the board's own order stands in. */
  error: Schema.NullOr(Schema.String),
});
export type BoardBriefResult = typeof BoardBriefResult.Type;

export const BoardDecisionsInput = Schema.Struct({});
export type BoardDecisionsInput = typeof BoardDecisionsInput.Type;

/** One decision from a card's newest summary, for finding why something was done a way. */
export const BoardDecisionEntry = Schema.Struct({
  summaryId: TrimmedNonEmptyString,
  cardId: BoardCardId,
  threadId: Schema.NullOr(ThreadId),
  author: BoardSummaryAuthor,
  decision: Schema.String,
  reason: Schema.String,
  createdAt: IsoDateTime,
});
export type BoardDecisionEntry = typeof BoardDecisionEntry.Type;

/** Every card's current decisions, newest first. */
export const BoardDecisionsResult = Schema.Struct({
  decisions: ForwardCompatibleArray(BoardDecisionEntry),
});
export type BoardDecisionsResult = typeof BoardDecisionsResult.Type;

export const BoardListInput = Schema.Struct({});
export type BoardListInput = typeof BoardListInput.Type;

export const BoardListResult = Schema.Struct({
  cards: ForwardCompatibleArray(BoardCard),
  /** Attached threads move their card between doing and review. */
  autoFlow: Schema.Boolean,
  /** The document library's folder on the server's machine; every summary is written there. */
  docsDir: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  /** A model orders today's list; off, the board's own order stands and no model is asked. */
  briefEnabled: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  /** When the day's brief is written on its own, HH:MM on the server's clock. */
  briefTime: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  modules: ForwardCompatibleArray(BoardModule).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
});
export type BoardListResult = typeof BoardListResult.Type;

export const BoardMutation = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("card.create"),
    cardId: BoardCardId,
    title: BoardCardTitle,
    details: Schema.optional(BoardCardDetails),
    column: Schema.optional(BoardColumn),
    projectId: Schema.optional(Schema.NullOr(ProjectId)),
    dueDate: Schema.optional(Schema.NullOr(BoardDueDate)),
    pinned: Schema.optional(Schema.Boolean),
    threadIds: Schema.optional(Schema.Array(ThreadId)),
    sideTaskId: Schema.optional(Schema.NullOr(ThreadSideTaskId)),
    /** Makes the card a task of this requirement; it takes the requirement's project unless given. */
    parentCardId: Schema.optional(Schema.NullOr(BoardCardId)),
    executor: Schema.optional(BoardExecutor),
    acceptance: Schema.optional(BoardCardAcceptance),
    blockedBy: Schema.optional(Schema.Array(BoardCardId).check(Schema.isMaxLength(MAX_BLOCKERS))),
    /** Only a top-level card takes a module; a task belongs to its requirement's. */
    moduleId: Schema.optional(Schema.NullOr(BoardModuleId)),
    /** Makes the top-level card a sub-requirement of this requirement. */
    partOfCardId: Schema.optional(Schema.NullOr(BoardCardId)),
  }),
  Schema.Struct({
    type: Schema.Literal("card.update"),
    cardId: BoardCardId,
    title: Schema.optional(BoardCardTitle),
    details: Schema.optional(BoardCardDetails),
    projectId: Schema.optional(Schema.NullOr(ProjectId)),
    dueDate: Schema.optional(Schema.NullOr(BoardDueDate)),
    pinned: Schema.optional(Schema.Boolean),
    executor: Schema.optional(BoardExecutor),
    acceptance: Schema.optional(BoardCardAcceptance),
    autoAdvance: Schema.optional(Schema.Boolean),
    taskWorkspace: Schema.optional(BoardTaskWorkspace),
    startDate: Schema.optional(Schema.NullOr(BoardDueDate)),
    moduleId: Schema.optional(Schema.NullOr(BoardModuleId)),
    /** The whole step list, as the user edits a planned task's steps. */
    steps: Schema.optional(Schema.Array(BoardTaskStep).check(Schema.isMaxLength(MAX_TASK_STEPS))),
    /** A requirement's own thread; null lets the next task start a new one. */
    homeThreadId: Schema.optional(Schema.NullOr(ThreadId)),
    /** Makes the top-level card a sub-requirement of this requirement, or null a plain one again. */
    partOfCardId: Schema.optional(Schema.NullOr(BoardCardId)),
  }),
  Schema.Struct({
    // Replaces the card's whole dependency list. Tasks depend on tasks of the same requirement,
    // top-level cards on top-level cards; a cycle is refused.
    type: Schema.Literal("card.setDeps"),
    cardId: BoardCardId,
    blockedBy: Schema.Array(BoardCardId).check(Schema.isMaxLength(MAX_BLOCKERS)),
  }),
  Schema.Struct({
    // Moves the card to done and keeps the summary. A requirement without one gets a summary
    // gathered from its tasks'.
    type: Schema.Literal("card.complete"),
    cardId: BoardCardId,
    summary: Schema.optional(BoardSummaryInput),
  }),
  Schema.Struct({
    // Not done yet: back to doing, and the note goes to the card's newest thread so it carries on.
    type: Schema.Literal("card.sendBack"),
    cardId: BoardCardId,
    note: Schema.String.check(Schema.isMaxLength(10_000)),
  }),
  Schema.Struct({
    // Moves a card into a column; orderedCardIds is that column's order afterwards, when the user placed it.
    type: Schema.Literal("card.move"),
    cardId: BoardCardId,
    column: BoardColumn,
    orderedCardIds: Schema.optional(Schema.Array(BoardCardId)),
  }),
  Schema.Struct({
    // Takes the thread off any other card first.
    type: Schema.Literal("card.attachThread"),
    cardId: BoardCardId,
    threadId: ThreadId,
  }),
  Schema.Struct({
    type: Schema.Literal("card.detachThread"),
    cardId: BoardCardId,
    threadId: ThreadId,
  }),
  Schema.Struct({ type: Schema.Literal("card.archive"), cardId: BoardCardId }),
  Schema.Struct({ type: Schema.Literal("card.restore"), cardId: BoardCardId }),
  /** Only an archived card can be deleted for good. */
  Schema.Struct({ type: Schema.Literal("card.delete"), cardId: BoardCardId }),
  Schema.Struct({ type: Schema.Literal("board.setAutoFlow"), enabled: Schema.Boolean }),
  Schema.Struct({
    type: Schema.Literal("board.setBrief"),
    enabled: Schema.Boolean,
    /** HH:MM; the brief for the day is written once this time has passed. */
    time: Schema.optional(Schema.String.check(Schema.isPattern(/^([01]\d|2[0-3]):[0-5]\d$/))),
  }),
  Schema.Struct({
    type: Schema.Literal("module.create"),
    moduleId: BoardModuleId,
    name: BoardModuleName,
    template: Schema.optional(BoardModuleTemplate),
    color: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(40)))),
  }),
  Schema.Struct({
    type: Schema.Literal("module.update"),
    moduleId: BoardModuleId,
    name: Schema.optional(BoardModuleName),
    template: Schema.optional(BoardModuleTemplate),
    color: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(40)))),
  }),
  /** Hides the module; its cards keep it, so restoring brings them back together. */
  Schema.Struct({ type: Schema.Literal("module.archive"), moduleId: BoardModuleId }),
  Schema.Struct({ type: Schema.Literal("module.restore"), moduleId: BoardModuleId }),
  /** Takes back a task an agent added, while nobody has started it. */
  Schema.Struct({ type: Schema.Literal("card.undoAdd"), cardId: BoardCardId }),
  /** Takes a proposed plan: the requirement and its draft tasks join the board. */
  Schema.Struct({
    type: Schema.Literal("plan.confirm"),
    cardId: BoardCardId,
    /** The planned tasks the user saw; refused if the plan changed since. */
    taskIds: Schema.optional(Schema.Array(BoardCardId).check(Schema.isMaxLength(MAX_PLAN_TASKS))),
  }),
  /** Turns a proposed plan down: its draft tasks, and its requirement if that was a draft too, go. */
  Schema.Struct({
    type: Schema.Literal("plan.reject"),
    cardId: BoardCardId,
    /** The planned tasks the user saw; refused if the plan changed since. */
    taskIds: Schema.optional(Schema.Array(BoardCardId).check(Schema.isMaxLength(MAX_PLAN_TASKS))),
  }),
  /** Moves the document library; null puts it back in `board-docs` in the home folder. */
  Schema.Struct({
    type: Schema.Literal("docs.setDir"),
    dir: Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(1_000))),
  }),
  /** Writes every file in the document library again from the board. */
  Schema.Struct({ type: Schema.Literal("docs.rebuild") }),
]);
export type BoardMutation = typeof BoardMutation.Type;

export const BoardMutationResult = BoardListResult;
export type BoardMutationResult = typeof BoardMutationResult.Type;

export class BoardError extends Schema.TaggedError<BoardError>()("BoardError", {
  message: Schema.String,
  cardId: Schema.optional(BoardCardId),
  cause: Schema.optional(Schema.Defect()),
}) {}

/** A finished task as the next one's first message tells it. */
export interface BoardTaskPromptUpstream {
  readonly title: string;
  readonly headline: string | null;
  readonly decisions?: ReadonlyArray<BoardDecision>;
  readonly openItems?: string;
  /** The branch its work is on, when it ran in a worktree of its own. */
  readonly branch?: string | null;
}

export interface BoardTaskPromptOptions {
  /** The branch this task's new worktree starts from. */
  readonly startsFrom?: string | null;
  /** The task works on a branch of its own, so later tasks only see what it commits. */
  readonly commitFirst?: boolean;
}

/**
 * The first message for a task's thread: the work, its requirement, what done means, what the
 * tasks before it concluded, and how to hand it back. Agent-facing, so it stays English.
 */
/**
 * Whether a card something waits on still holds it back. Archived or gone, it does not. A card
 * with tasks (a requirement another requirement's task waits on) holds it until every live task is
 * done, whichever column it sits in, so its own acceptance does not keep the next work waiting;
 * a card without tasks holds it until it is done.
 */
export function blockerHolds(
  blocker: Pick<BoardCard, "id" | "column" | "archivedAt" | "parentCardId"> | undefined,
  cards: Iterable<Pick<BoardCard, "parentCardId" | "archivedAt" | "draft" | "column">>,
): boolean {
  if (blocker === undefined || blocker.archivedAt !== null) return false;
  // A task has no tasks of its own: its column says it all.
  if (blocker.parentCardId !== null) return blocker.column !== "done";
  let tasks = 0;
  for (const card of cards) {
    if (card.parentCardId !== blocker.id || card.archivedAt !== null || card.draft) continue;
    if (card.column !== "done") return true;
    tasks += 1;
  }
  return tasks === 0 && blocker.column !== "done";
}

/**
 * Every card a card waits on: its own, and for a task its requirement's too, so a
 * sub-requirement's work starts only once what the sub-requirement waits on is done.
 */
export function blockersOf(
  card: Pick<BoardCard, "blockedBy" | "parentCardId">,
  byId: { readonly get: (id: BoardCardId) => Pick<BoardCard, "blockedBy"> | undefined },
): ReadonlyArray<BoardCardId> {
  const inherited =
    card.parentCardId === null ? [] : (byId.get(card.parentCardId)?.blockedBy ?? []);
  return inherited.length === 0 ? card.blockedBy : [...card.blockedBy, ...inherited];
}

export function boardTaskPrompt(
  task: Pick<BoardCard, "title" | "details" | "acceptance"> & Partial<Pick<BoardCard, "steps">>,
  requirement: Pick<BoardCard, "title"> | null,
  upstream: ReadonlyArray<BoardTaskPromptUpstream>,
  options: BoardTaskPromptOptions = {},
): string {
  const parts = [task.title];
  if (requirement !== null) parts.push(`Part of: ${requirement.title}`);
  const details = task.details.trim();
  if (details.length > 0) parts.push(details);
  const acceptance = task.acceptance.trim();
  if (acceptance.length > 0) parts.push(`Done when:\n${acceptance}`);
  const steps = task.steps ?? [];
  if (steps.length > 0) {
    const lines = steps.map(
      (step, index) =>
        `${index + 1}. ${step.text}${step.doneWhen === undefined ? "" : ` (done when: ${step.doneWhen})`}${step.status === "done" ? " [done]" : ""}`,
    );
    parts.push(`Steps planned for it:\n${lines.join("\n")}`);
  }
  if (upstream.length > 0) {
    const lines = upstream.flatMap((entry) => [
      entry.headline === null ? `- ${entry.title}` : `- ${entry.title}: ${entry.headline}`,
      ...(entry.decisions ?? []).map((decision) =>
        decision.reason.trim().length === 0
          ? `  - Decided: ${decision.decision}`
          : `  - Decided: ${decision.decision} (${decision.reason.trim()})`,
      ),
      ...((entry.openItems ?? "").trim().length === 0
        ? []
        : [`  - Left open: ${(entry.openItems ?? "").trim().replace(/\n+/g, "; ")}`]),
      ...(entry.branch === undefined || entry.branch === null
        ? []
        : [`  - Branch: ${entry.branch}`]),
    ]);
    parts.push(`Finished before this:\n${lines.join("\n")}`);
  }
  const startsFrom = options.startsFrom ?? null;
  if (startsFrom !== null) {
    const others = [
      ...new Set(
        upstream.flatMap((entry) =>
          entry.branch === undefined || entry.branch === null || entry.branch === startsFrom
            ? []
            : [entry.branch],
        ),
      ),
    ];
    parts.push(
      others.length === 0
        ? `This worktree starts from ${startsFrom}.`
        : `This worktree starts from ${startsFrom}. Merge ${others.join(", ")} first if you need that work too.`,
    );
  }
  if (requirement !== null) {
    parts.push(
      "If you have the board_set_steps tool, keep this task's steps on the board with it: start from the steps planned above when there are any, keeping their wording and done-when (if more than 12 of them are still to do, merge those into a few stages first), or list your own before you start: usually 3 to 8 stages that can each be checked once done, each with a short done-when, the small actions inside a stage not listed. Call it again as you go: mark the step you are on running, and a step done once its done-when holds, with what came of it in `result` when there is something to note (a PR number, a version). Add steps when more work turns up (a send-back, or something the user asks for). Work that should be delivered on its own is not a step: add it to the requirement with board_add_task.",
    );
    parts.push(
      options.commitFirst === true
        ? "When this task is done, commit your changes on this branch (the tasks after it start from it), then call board_complete_task with a summary of what you did and decided."
        : "When this task is done, call board_complete_task with a summary of what you did and decided.",
    );
  }
  return parts.join("\n\n");
}

const addDays = (day: string, days: number) =>
  DateTime.formatIsoDateUtc(DateTime.add(DateTime.makeUnsafe(`${day}T00:00:00Z`), { days }));

/**
 * A week's report in Markdown: what was finished (grouped, with each card's one line), how each
 * requirement moved, what is under way, and what falls due next week. Written for people.
 */
export function boardWeeklyReport(input: {
  readonly cards: ReadonlyArray<BoardCard>;
  /** The week's Monday, YYYY-MM-DD. */
  readonly weekStart: string;
  /** The calendar day an ISO time falls on, in the user's time zone. */
  readonly dayOf: (iso: string) => string;
  /** The group a top-level card is reported under: its module or project, or null. */
  readonly groupOf: (card: BoardCard) => string | null;
  /**
   * The week is over. The board only knows where things stand now, so a past week's report
   * leaves out what was under way, what fell due next, and running task counts.
   */
  readonly past?: boolean;
}): string {
  const { cards, weekStart } = input;
  const past = input.past === true;
  const weekEnd = addDays(weekStart, 6);
  const live = cards.filter((card) => card.archivedAt === null && !card.draft);
  const byId = new Map(live.map((card) => [card.id, card]));
  const inWeek = (iso: string | null) => {
    if (iso === null) return false;
    const day = input.dayOf(iso);
    return day >= weekStart && day <= weekEnd;
  };
  const topOf = (card: BoardCard) =>
    card.parentCardId === null ? card : (byId.get(card.parentCardId) ?? card);
  const label = (card: BoardCard) =>
    card.parentCardId === null ? card.title : `${topOf(card).title} › ${card.title}`;
  const hasTasks = new Set(live.flatMap((card) => card.parentCardId ?? []));

  const done = live
    .filter((card) => card.column === "done" && inWeek(card.completedAt))
    .sort((a, b) => (a.completedAt ?? "").localeCompare(b.completedAt ?? ""));
  const groups = new Map<string, Array<BoardCard>>();
  for (const card of done) {
    const group = input.groupOf(topOf(card)) ?? "Other";
    groups.set(group, [...(groups.get(group) ?? []), card]);
  }
  const requirements = live.filter(
    (card) =>
      hasTasks.has(card.id) &&
      (card.column !== "done" || inWeek(card.completedAt)) &&
      live.some((task) => task.parentCardId === card.id && inWeek(task.completedAt)),
  );
  const underWay = live.filter(
    (card) =>
      !past && (card.column === "doing" || card.column === "review") && !hasTasks.has(card.id),
  );
  const nextWeekEnd = addDays(weekEnd, 7);
  const dueNext = live.filter(
    (card) =>
      !past &&
      card.column !== "done" &&
      card.dueDate !== null &&
      card.dueDate > weekEnd &&
      card.dueDate <= nextWeekEnd,
  );

  const lines = [`# Week of ${weekStart} to ${weekEnd}`, ""];
  lines.push(`## Finished (${done.length})`, "");
  if (done.length === 0) lines.push("Nothing finished this week.", "");
  for (const [group, entries] of groups) {
    lines.push(`### ${group}`);
    for (const card of entries) {
      lines.push(
        card.summaryHeadline === null
          ? `- **${label(card)}**`
          : `- **${label(card)}**: ${card.summaryHeadline}`,
      );
    }
    lines.push("");
  }
  if (requirements.length > 0) {
    lines.push("## Requirements", "");
    for (const requirement of requirements) {
      const tasks = live.filter((task) => task.parentCardId === requirement.id);
      const finished = tasks.filter((task) => task.column === "done").length;
      const thisWeek = tasks.filter((task) => inWeek(task.completedAt)).length;
      lines.push(
        past
          ? `- ${requirement.title}: ${thisWeek} tasks done this week` +
              (requirement.column === "done" && inWeek(requirement.completedAt) ? ", accepted" : "")
          : `- ${requirement.title}: ${finished}/${tasks.length} tasks done, ${thisWeek} this week` +
              (requirement.column === "done" ? ", accepted" : "") +
              (requirement.dueDate === null ? "" : `, due ${requirement.dueDate}`),
      );
    }
    lines.push("");
  }
  if (underWay.length > 0) {
    lines.push("## Under way", "");
    for (const card of underWay) {
      lines.push(`- ${label(card)}${card.column === "review" ? " (waiting for a check)" : ""}`);
    }
    lines.push("");
  }
  if (dueNext.length > 0) {
    lines.push("## Due next week", "");
    for (const card of [...dueNext].sort((a, b) =>
      (a.dueDate ?? "").localeCompare(b.dueDate ?? ""),
    )) {
      lines.push(`- ${card.dueDate}: ${label(card)}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}
