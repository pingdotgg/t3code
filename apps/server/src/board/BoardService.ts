import {
  type BoardCard,
  BoardCardId,
  type BoardCardSummariesResult,
  type BoardCardSummary,
  type BoardColumn,
  BOARD_COLUMNS,
  type BoardDecisionsResult,
  BoardError,
  type BoardListResult,
  type BoardModule,
  BOARD_MODULE_TEMPLATES,
  type BoardMutation,
  BoardDecision,
  type BoardSummaryAuthor,
  type BoardSummaryInput,
  BoardSummaryFacts,
  BoardSummaryOutput,
  blockersOf,
  boardTaskPrompt,
  BoardTaskStep,
  MAX_TASK_STEPS,
  type BoardTaskPromptOptions,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  type ThreadId,
  type ThreadSideTaskId,
} from "@t3tools/contracts";
import * as NodeOS from "node:os";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { ensureBoardSchema } from "./boardSchema.ts";

/** Enough for a long-used board; archived cards past it drop off the list first. */
const LIST_LIMIT = 2000;
const AUTO_FLOW_PREF = "auto_flow";
const DOCS_DIR_PREF = "docs_dir";
/** Read by the brief too, which asks a model only while it is on. */
export const BRIEF_PREF = "brief_enabled";
export const BRIEF_TIME_PREF = "brief_time";
/** Summaries read for the decisions view; years of work stay well under it. */
const DECISIONS_LIMIT = 2000;

export class BoardService extends Context.Service<
  BoardService,
  {
    readonly list: () => Effect.Effect<BoardListResult, BoardError>;
    readonly subscribeList: () => Stream.Stream<BoardListResult, BoardError>;
    readonly mutate: (mutation: BoardMutation) => Effect.Effect<BoardListResult, BoardError>;
    /** Moves the thread's card after its run state changed; a no-op for unattached threads. */
    readonly syncThread: (threadId: ThreadId) => Effect.Effect<void, BoardError>;
    /** The card a thread sits on, if any. */
    readonly cardForThread: (threadId: ThreadId) => Effect.Effect<BoardCard | null, BoardError>;
    /** A card's summaries, newest first; a requirement adds its tasks' newest ones. */
    readonly cardSummaries: (
      cardId: BoardCardId,
    ) => Effect.Effect<BoardCardSummariesResult, BoardError>;
    /** Records where the document library keeps a card; it does not count as a card change. */
    readonly setDocPaths: (
      paths: ReadonlyArray<{ readonly cardId: BoardCardId; readonly docPath: string | null }>,
    ) => Effect.Effect<void, BoardError>;
    /** Fires when the user asks for the whole document library to be written again. */
    readonly docsRebuilds: () => Stream.Stream<void>;
    /** The decisions in every card's newest summary, newest first. */
    readonly decisions: () => Effect.Effect<BoardDecisionsResult, BoardError>;
    /** Moves a card to done and keeps its summary; what `card.complete` and agents call. */
    readonly complete: (input: CompleteInput) => Effect.Effect<BoardListResult, BoardError>;
    /**
     * Adds tasks to a requirement in one change. `waitsOn` and `blocks` name existing cards by id
     * or tasks of the same call by `ref`; a bad reference or a cycle adds nothing.
     */
    readonly addTasks: (input: {
      readonly requirementId: BoardCardId;
      readonly tasks: ReadonlyArray<NewTask>;
      /** A plan the user still has to confirm; its tasks stay off the board until then. */
      readonly draft?: boolean;
      /** An agent added them, so the user may take them back until they start. */
      readonly addedBy?: "agent" | "user";
      /** The task being worked on when they were found. */
      readonly originCardId?: BoardCardId | null;
      /**
       * The plan replaces the requirement's earlier draft tasks, if any; "required" refuses when
       * there are none, since the plan it revises was confirmed or turned down already.
       */
      readonly replaceDrafts?: boolean | "required";
    }) => Effect.Effect<ReadonlyArray<BoardCardId>, BoardError>;
    /** Starts a requirement on the board for an agent's plan, as a draft until the user confirms. */
    readonly createDraftRequirement: (input: {
      readonly title: string;
      readonly projectId: ProjectId | null;
      readonly threadId: ThreadId;
    }) => Effect.Effect<BoardCardId, BoardError>;
    /**
     * Makes a card without tasks a requirement: its work so far (title, column, threads,
     * summaries) moves to a first task under it. Returns that task.
     */
    readonly upgradeToRequirement: (cardId: BoardCardId) => Effect.Effect<BoardCardId, BoardError>;
    /**
     * The first message for a task's thread: its requirement, what done means, and the summaries
     * of the tasks it waited on.
     */
    readonly taskPrompt: (
      cardId: BoardCardId,
      options?: TaskPromptOptions,
    ) => Effect.Effect<string, BoardError>;
    /** Puts a thread on a ready task and moves the task to doing. */
    readonly startTask: (input: {
      readonly cardId: BoardCardId;
      readonly threadId: ThreadId;
    }) => Effect.Effect<BoardListResult, BoardError>;
    /**
     * Takes a ready task of an auto-advancing requirement for a launch about to happen: moves it to
     * doing so nothing else starts it meanwhile. False when it is no longer ready.
     */
    readonly claimTask: (cardId: BoardCardId) => Effect.Effect<boolean, BoardError>;
    /** Gives back a claimed task whose launch did not happen, if no thread got on it since. */
    readonly releaseTask: (cardId: BoardCardId) => Effect.Effect<void, BoardError>;
    /**
     * Makes a thread a requirement's own thread, unless the requirement has a live one or the
     * thread already is another live requirement's own.
     */
    readonly claimHome: (
      requirementId: BoardCardId,
      threadId: ThreadId,
    ) => Effect.Effect<void, BoardError>;
    /**
     * Replaces a card's steps with the agent's latest list. Steps already done stay even when
     * the new list leaves them out, so finished work never drops off the board.
     */
    readonly setSteps: (
      cardId: BoardCardId,
      steps: ReadonlyArray<BoardTaskStep>,
    ) => Effect.Effect<ReadonlyArray<BoardTaskStep>, BoardError>;
  }
>()("t3/board/BoardService") {}

interface CardRow {
  readonly card_id: string;
  readonly title: string;
  readonly details: string;
  readonly column_key: string;
  readonly project_id: string | null;
  readonly due_date: string | null;
  readonly pinned: number;
  readonly sort_order: number | null;
  readonly side_task_id: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly completed_at: string | null;
  readonly archived_at: string | null;
  readonly parent_card_id: string | null;
  readonly executor: string;
  readonly acceptance: string;
  readonly summary_headline: string | null;
  readonly auto_advance: number;
  readonly task_workspace: string;
  readonly doc_path: string | null;
  readonly start_date: string | null;
  readonly started_at: string | null;
  readonly draft: number;
  readonly module_id: string | null;
  readonly origin_card_id: string | null;
  readonly added_by: string | null;
  readonly steps: string | null;
  readonly home_thread_id: string | null;
  readonly part_of_card_id: string | null;
}

interface ModuleRow {
  readonly module_id: string;
  readonly name: string;
  readonly color: string | null;
  readonly template: string;
  readonly sort_order: number | null;
  readonly created_at: string;
  readonly archived_at: string | null;
}

const toModule = (row: ModuleRow): BoardModule => ({
  id: row.module_id,
  name: row.name,
  color: row.color,
  template: (BOARD_MODULE_TEMPLATES as ReadonlyArray<string>).includes(row.template)
    ? (row.template as BoardModule["template"])
    : "general",
  sortOrder: row.sort_order,
  createdAt: row.created_at,
  archivedAt: row.archived_at,
});

export interface TaskPromptOptions extends BoardTaskPromptOptions {
  /** Each finished upstream task's branch, by card id, when it worked in a worktree of its own. */
  readonly upstreamBranches?: ReadonlyMap<string, string>;
}

export interface NewTask {
  /** A name for this task inside one call, for the other tasks' `waitsOn` and `blocks`. */
  readonly ref?: string | undefined;
  readonly title: string;
  readonly details?: string | undefined;
  readonly acceptance?: string | undefined;
  readonly executor?: "agent" | "human" | undefined;
  readonly waitsOn?: ReadonlyArray<string> | undefined;
  readonly blocks?: ReadonlyArray<string> | undefined;
  /** Its steps, planned with it: each starts pending. */
  readonly steps?:
    | ReadonlyArray<{ readonly text: string; readonly doneWhen?: string | undefined }>
    | undefined;
  /** A sub-requirement of the requirement instead of a task: a card of its own with tasks. */
  readonly subRequirement?: boolean | undefined;
  /** The `ref` of the sub-requirement in the same call this task belongs to. */
  readonly partOf?: string | undefined;
}

interface CompleteInput {
  readonly cardId: BoardCardId;
  readonly summary: BoardSummaryInput | undefined;
  readonly author: BoardSummaryAuthor;
  readonly threadId: ThreadId | null;
  /** The outputs as checked on disk; without them the summary's own list is kept unchecked. */
  readonly outputs?: ReadonlyArray<BoardSummaryOutput>;
  /** What git saw of the work; branch, pull requests and duration the board reads itself. */
  readonly git?: Pick<BoardSummaryFacts, "commits" | "diffStat">;
}

interface ThreadRow {
  readonly thread_id: string;
  readonly card_id: string;
}

const isColumn = (value: string): value is BoardColumn =>
  (BOARD_COLUMNS as ReadonlyArray<string>).includes(value);

interface DepRow {
  readonly card_id: string;
  readonly blocked_by_card_id: string;
}

interface SummaryRow {
  readonly summary_id: string;
  readonly card_id: string;
  readonly kind: string;
  readonly author: string;
  readonly thread_id: string | null;
  readonly headline: string;
  readonly did: string;
  readonly decisions: string;
  readonly rejected: string;
  readonly open_items: string;
  readonly outputs: string | null;
  readonly facts: string | null;
  readonly created_at: string;
}

const parseDecisions = (json: string): Array<BoardDecision> => {
  try {
    const value: unknown = JSON.parse(json);
    if (!Array.isArray(value)) return [];
    return value.flatMap((entry: unknown) => {
      if (typeof entry !== "object" || entry === null) return [];
      const { decision, reason } = entry as { decision?: unknown; reason?: unknown };
      if (typeof decision !== "string" || decision.trim().length === 0) return [];
      return [
        {
          decision: decision as BoardDecision["decision"],
          reason: typeof reason === "string" ? reason : "",
        },
      ];
    });
  } catch {
    return [];
  }
};

const toSummary = (row: SummaryRow): BoardCardSummary => ({
  summaryId: row.summary_id as BoardCardSummary["summaryId"],
  cardId: BoardCardId.make(row.card_id),
  kind: row.kind === "requirement" ? "requirement" : "task",
  author: row.author === "agent" || row.author === "system" ? row.author : "user",
  threadId: row.thread_id as ThreadId | null,
  headline: row.headline,
  did: row.did,
  decisions: parseDecisions(row.decisions),
  rejected: row.rejected,
  openItems: row.open_items,
  outputs: decodeOutputs(row.outputs),
  facts: decodeFacts(row.facts),
  createdAt: row.created_at,
});

const SUMMARY_HEADLINE_MAX = 200;

const encodeDecisions = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(BoardDecision)));
const OutputsJson = Schema.fromJsonString(Schema.Array(BoardSummaryOutput));
const FactsJson = Schema.fromJsonString(BoardSummaryFacts);
const encodeOutputs = Schema.encodeEffect(OutputsJson);
const encodeFacts = Schema.encodeEffect(FactsJson);
const decodeOutputsJson = Schema.decodeExit(OutputsJson);
const decodeFactsJson = Schema.decodeExit(FactsJson);
const decodeOutputs = (json: string | null): Array<BoardSummaryOutput> => {
  if (json === null) return [];
  const result = decodeOutputsJson(json);
  return result._tag === "Success" ? [...result.value] : [];
};
const StepsJson = Schema.fromJsonString(Schema.Array(BoardTaskStep));
const encodeSteps = Schema.encodeEffect(StepsJson);
const decodeStepsJson = Schema.decodeExit(StepsJson);
const decodeSteps = (json: string | null): Array<BoardTaskStep> => {
  if (json === null) return [];
  const result = decodeStepsJson(json);
  return result._tag === "Success" ? [...result.value] : [];
};
const decodeFacts = (json: string | null): BoardSummaryFacts | null => {
  if (json === null) return null;
  const result = decodeFactsJson(json);
  return result._tag === "Success" ? result.value : null;
};

const clip = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;

/**
 * The summary a requirement gets when the user accepts it without writing one: its tasks' lines,
 * decisions and open items gathered as they were written.
 */
function gatherRequirementSummary(
  tasks: ReadonlyArray<{ readonly title: string; readonly summary: BoardCardSummary | null }>,
): BoardSummaryInput {
  const lines = tasks.map((task) =>
    task.summary === null ? `- ${task.title}` : `- ${task.title}: ${task.summary.headline}`,
  );
  const decisions = tasks.flatMap((task) => task.summary?.decisions ?? []).slice(0, 50);
  const openItems = tasks
    .flatMap((task) => {
      const items = task.summary?.openItems.trim() ?? "";
      return items.length === 0 ? [] : [`${task.title}:\n${items}`];
    })
    .join("\n\n");
  const headline = `Finished ${tasks.length} ${tasks.length === 1 ? "task" : "tasks"}`;
  return {
    headline: headline as BoardSummaryInput["headline"],
    did: clip(lines.join("\n"), 20_000),
    decisions,
    openItems: clip(openItems, 10_000),
  };
}

/**
 * A requirement's column, taken from its tasks: all done waits for the user in review, none
 * started stays in todo, anything in between is doing. A done requirement keeps its place while
 * every task stays done. Null when nothing changes.
 */
export function rollupColumn(
  current: BoardColumn,
  taskColumns: ReadonlyArray<BoardColumn>,
): BoardColumn | null {
  if (taskColumns.length === 0) return null;
  let next: BoardColumn;
  if (taskColumns.every((column) => column === "done")) {
    next = current === "done" ? "done" : "review";
  } else if (taskColumns.every((column) => column === "todo")) {
    next = "todo";
  } else {
    next = "doing";
  }
  return next === current ? null : next;
}

/** True when `from` waits, directly or through others, on `target`. */
function dependsOn(
  deps: ReadonlyMap<string, ReadonlyArray<string>>,
  from: string,
  target: string,
): boolean {
  const seen = new Set<string>();
  const stack = [from];
  while (stack.length > 0) {
    const next = stack.pop() as string;
    if (next === target) return true;
    if (seen.has(next)) continue;
    seen.add(next);
    stack.push(...(deps.get(next) ?? []));
  }
  return false;
}

const toCard = (
  row: CardRow,
  threadIds: ReadonlyArray<ThreadId>,
  blockedBy: ReadonlyArray<string>,
  pastThreadIds: ReadonlyArray<ThreadId> = [],
): BoardCard => ({
  id: BoardCardId.make(row.card_id),
  title: row.title,
  details: row.details,
  column: isColumn(row.column_key) ? row.column_key : "todo",
  projectId: row.project_id as ProjectId | null,
  dueDate: row.due_date,
  pinned: row.pinned !== 0,
  sortOrder: row.sort_order,
  threadIds: [...threadIds],
  sideTaskId: row.side_task_id as ThreadSideTaskId | null,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  completedAt: row.completed_at,
  archivedAt: row.archived_at,
  parentCardId: row.parent_card_id === null ? null : BoardCardId.make(row.parent_card_id),
  executor: row.executor === "human" ? "human" : "agent",
  acceptance: row.acceptance,
  blockedBy: blockedBy.map((id) => BoardCardId.make(id)),
  summaryHeadline: row.summary_headline,
  autoAdvance: row.auto_advance !== 0,
  taskWorkspace: row.task_workspace === "shared" ? "shared" : "worktree",
  docPath: row.doc_path,
  startDate: row.start_date,
  startedAt: row.started_at,
  draft: row.draft !== 0,
  moduleId: row.module_id,
  originCardId: row.origin_card_id === null ? null : BoardCardId.make(row.origin_card_id),
  addedByAgent: row.added_by === "agent",
  steps: decodeSteps(row.steps),
  homeThreadId: row.home_thread_id as ThreadId | null,
  partOfCardId: row.part_of_card_id === null ? null : BoardCardId.make(row.part_of_card_id),
  pastThreadIds: [...pastThreadIds],
});

const boardError = (message: string, options?: { cardId?: string; cause?: unknown }) =>
  new BoardError({
    message,
    ...(options?.cardId === undefined ? {} : { cardId: BoardCardId.make(options.cardId) }),
    ...(options?.cause === undefined ? {} : { cause: options.cause }),
  });

const ACTIVE_RUN_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);

/** working: an agent is on it. waiting: it stopped for the user. idle: nothing to say. */
export function threadBoardActivity(
  shell: Pick<OrchestrationV2ThreadShell, "activeRunId" | "status" | "pendingRuntimeRequest">,
): "working" | "waiting" | "idle" {
  const request = shell.pendingRuntimeRequest;
  if (request !== null && request.blocking !== false) return "waiting";
  if (shell.activeRunId !== null || ACTIVE_RUN_STATUSES.has(shell.status)) return "working";
  return shell.status === "idle" ? "idle" : "waiting";
}

/**
 * The column a card's threads put it in. Any working thread keeps it in doing; once none works,
 * a thread that stopped for the user moves it to review. Done and archived cards stay put.
 */
function autoFlowColumn(
  card: Pick<BoardCard, "column" | "archivedAt">,
  activities: ReadonlyArray<"working" | "waiting" | "idle">,
  options: { readonly allowReview: boolean },
): BoardColumn | null {
  if (card.column === "done" || card.archivedAt !== null) return null;
  if (activities.includes("working")) return card.column === "doing" ? null : "doing";
  if (!options.allowReview || !activities.includes("waiting")) return null;
  return card.column === "review" ? null : "review";
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* ensureBoardSchema.pipe(Effect.orDie);
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const random = yield* SecureRandom.SecureRandom;
  // Notifications re-emit the full list; slow subscribers need only the newest dirty signal.
  const changes = yield* PubSub.sliding<void>(1);
  const writes = yield* Semaphore.make(1);
  const path = yield* Path.Path;
  // Where the document library goes unless the user moved it: a plain folder in their home.
  const defaultDocsDir = path.join(NodeOS.homedir(), "board-docs");
  // Asks the document writer to write every file again.
  const rebuilds = yield* PubSub.sliding<void>(1);

  const readAutoFlow = sql<{ value: string }>`
    SELECT value FROM board_prefs WHERE pref_key = ${AUTO_FLOW_PREF}
  `.pipe(Effect.map((rows) => rows[0]?.value !== "false"));

  const readDocsDir = sql<{ value: string }>`
    SELECT value FROM board_prefs WHERE pref_key = ${DOCS_DIR_PREF}
  `.pipe(Effect.map((rows) => rows[0]?.value ?? defaultDocsDir));

  const readBoard = Effect.gen(function* () {
    const rows = yield* sql<CardRow>`
      SELECT card_id, title, details, column_key, project_id, due_date, pinned, sort_order,
        side_task_id, created_at, updated_at, completed_at, archived_at, parent_card_id, executor,
        acceptance, summary_headline, auto_advance, task_workspace, doc_path, start_date,
        started_at, draft, module_id, origin_card_id, added_by, steps, home_thread_id,
        part_of_card_id
      FROM board_cards
      ORDER BY archived_at IS NOT NULL, created_at DESC, rowid DESC
      LIMIT ${LIST_LIMIT}
    `;
    // Deleted threads drop off their card.
    const links = yield* sql<ThreadRow>`
      SELECT links.thread_id, links.card_id
      FROM board_card_threads AS links
      JOIN orchestration_v2_projection_threads AS threads
        ON threads.thread_id = links.thread_id AND threads.deleted_at IS NULL
      ORDER BY links.attached_at, links.rowid
    `;
    const byCard = new Map<string, Array<ThreadId>>();
    for (const link of links) {
      const list = byCard.get(link.card_id) ?? [];
      list.push(link.thread_id as ThreadId);
      byCard.set(link.card_id, list);
    }
    const depRows = yield* sql<DepRow>`
      SELECT card_id, blocked_by_card_id FROM board_card_deps ORDER BY created_at, rowid
    `;
    const blockersByCard = new Map<string, Array<string>>();
    for (const dep of depRows) {
      const list = blockersByCard.get(dep.card_id) ?? [];
      list.push(dep.blocked_by_card_id);
      blockersByCard.set(dep.card_id, list);
    }
    const past = yield* sql<ThreadRow>`
      SELECT past.thread_id, past.card_id
      FROM board_card_past_threads AS past
      JOIN orchestration_v2_projection_threads AS threads
        ON threads.thread_id = past.thread_id AND threads.deleted_at IS NULL
      ORDER BY past.left_at, past.rowid
    `;
    const pastByCard = new Map<string, Array<ThreadId>>();
    for (const link of past) {
      const list = pastByCard.get(link.card_id) ?? [];
      list.push(link.thread_id as ThreadId);
      pastByCard.set(link.card_id, list);
    }
    const cards = rows.map((row) =>
      toCard(
        row,
        byCard.get(row.card_id) ?? [],
        blockersByCard.get(row.card_id) ?? [],
        pastByCard.get(row.card_id) ?? [],
      ),
    );
    const brief = yield* sql<{ value: string }>`
      SELECT value FROM board_prefs WHERE pref_key = ${BRIEF_PREF}
    `;
    const modules = (yield* sql<ModuleRow>`
      SELECT * FROM board_modules
      ORDER BY archived_at IS NOT NULL, sort_order IS NULL, sort_order, created_at
    `).map(toModule);
    const briefTime = yield* sql<{ value: string }>`
      SELECT value FROM board_prefs WHERE pref_key = ${BRIEF_TIME_PREF}
    `;
    return {
      cards,
      modules,
      autoFlow: yield* readAutoFlow,
      docsDir: yield* readDocsDir,
      briefEnabled: brief[0]?.value !== "false",
      briefTime: briefTime[0]?.value ?? "08:30",
    };
  });

  const list: BoardService["Service"]["list"] = () =>
    readBoard.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError((cause) => boardError("Could not read the board.", { cause })),
    );

  const subscribeList: BoardService["Service"]["subscribeList"] = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Subscribe before reading to buffer concurrent changes.
        const subscription = yield* PubSub.subscribe(changes);
        return Stream.concat(
          Stream.fromEffect(list()),
          Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => list())),
        );
      }),
    );

  const readCardRow = (cardId: string) =>
    sql<CardRow>`
      SELECT card_id, title, details, column_key, project_id, due_date, pinned, sort_order,
        side_task_id, created_at, updated_at, completed_at, archived_at, parent_card_id, executor,
        acceptance, summary_headline, auto_advance, task_workspace, doc_path, start_date,
        started_at, draft, module_id, origin_card_id, added_by, steps, home_thread_id,
        part_of_card_id
      FROM board_cards WHERE card_id = ${cardId}
    `.pipe(Effect.map((rows) => rows[0] ?? null));

  const requireCard = Effect.fn("BoardService.requireCard")(function* (cardId: string) {
    const row = yield* readCardRow(cardId);
    if (row === null) return yield* boardError("The card was not found.", { cardId });
    return row;
  });

  const write = <A>(effect: Effect.Effect<A, SqlError.SqlError | BoardError>) =>
    writes.withPermit(sql.withTransaction(effect)).pipe(
      Effect.catchTags({
        SqlError: (cause) => Effect.fail(boardError("Could not save the board.", { cause })),
      }),
      Effect.tap(() => PubSub.publish(changes, undefined)),
    );

  const setColumn = (cardId: string, column: BoardColumn, now: string) =>
    sql`
      UPDATE board_cards
      SET column_key = ${column},
        completed_at = CASE WHEN ${column} = 'done' THEN COALESCE(completed_at, ${now}) ELSE NULL END,
        started_at = CASE WHEN ${column} = 'todo' THEN started_at ELSE COALESCE(started_at, ${now}) END,
        sort_order = CASE WHEN column_key = ${column} THEN sort_order ELSE NULL END,
        updated_at = ${now}
      WHERE card_id = ${cardId}
    `;

  const attach = Effect.fn("BoardService.attach")(function* (
    cardId: string,
    threadId: string,
    now: string,
  ) {
    // The card it leaves keeps a note of it, so its work can still be found and sent back.
    yield* sql`
        INSERT OR IGNORE INTO board_card_past_threads (card_id, thread_id, left_at)
        SELECT card_id, thread_id, ${now} FROM board_card_threads
        WHERE thread_id = ${threadId} AND card_id <> ${cardId}
      `;
    yield* sql`
        DELETE FROM board_card_past_threads WHERE card_id = ${cardId} AND thread_id = ${threadId}
      `;
    yield* sql`
        INSERT INTO board_card_threads (thread_id, card_id, attached_at)
        VALUES (${threadId}, ${cardId}, ${now})
        ON CONFLICT (thread_id) DO UPDATE SET card_id = excluded.card_id, attached_at = excluded.attached_at
      `;
  });

  const liveTaskColumns = (parentId: string) =>
    sql<{ column_key: string }>`
      SELECT column_key FROM board_cards
      WHERE parent_card_id = ${parentId} AND archived_at IS NULL AND draft = 0
    `.pipe(
      Effect.map((rows) =>
        rows.map((row): BoardColumn => (isColumn(row.column_key) ? row.column_key : "todo")),
      ),
    );

  /** Moves a requirement to the column its tasks add up to. */
  const rollup = Effect.fn("BoardService.rollup")(function* (parentId: string | null, now: string) {
    if (parentId === null) return;
    const parent = yield* readCardRow(parentId);
    if (parent === null || parent.archived_at !== null) return;
    const next = rollupColumn(
      isColumn(parent.column_key) ? parent.column_key : "todo",
      yield* liveTaskColumns(parentId),
    );
    if (next !== null) yield* setColumn(parentId, next, now);
  });

  /** A sub-requirement is part of a live top-level requirement that is not itself a part. */
  const requireSubRequirementParent = Effect.fn("BoardService.requireSubRequirementParent")(
    function* (partOf: string, cardId: string) {
      const whole = yield* requireCard(partOf);
      if (
        partOf === cardId ||
        whole.parent_card_id !== null ||
        whole.part_of_card_id !== null ||
        whole.archived_at !== null
      ) {
        return yield* boardError(
          "A sub-requirement belongs to a live top-level requirement that is not a sub-requirement itself.",
          { cardId },
        );
      }
    },
  );

  /**
   * The first thread to work a requirement's tasks becomes its own thread, and takes over from
   * one that was deleted.
   */
  const claimHome = (requirementId: string, threadId: string) =>
    sql`
      UPDATE board_cards SET home_thread_id = ${threadId}
      WHERE card_id = ${requirementId}
        AND (home_thread_id IS NULL OR home_thread_id NOT IN (
          SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL
        ))
        AND NOT EXISTS (
          SELECT 1 FROM board_cards AS other
          WHERE other.home_thread_id = ${threadId} AND other.card_id <> ${requirementId}
            AND other.archived_at IS NULL AND other.column_key <> 'done'
        )
    `;

  /** Replaces a card's dependencies after checking they stay on one level and form no cycle. */
  const replaceDeps = Effect.fn("BoardService.replaceDeps")(function* (
    row: CardRow,
    blockedBy: ReadonlyArray<string>,
    now: string,
  ) {
    const wanted = [...new Set(blockedBy)];
    if (wanted.includes(row.card_id)) {
      return yield* boardError("A card cannot wait on itself.", { cardId: row.card_id });
    }
    for (const blockerId of wanted) {
      const blocker = yield* requireCard(blockerId);
      if (blocker.parent_card_id === row.parent_card_id) continue;
      // A task may also wait on another top-level card, such as a requirement whose work must
      // be done first, but not on its own requirement, which only finishes after it.
      const otherTopLevel =
        row.parent_card_id !== null &&
        blocker.parent_card_id === null &&
        blocker.card_id !== row.parent_card_id &&
        (blocker.draft === 0 || blocker.part_of_card_id === row.parent_card_id);
      // A sub-requirement may start after some of its requirement's tasks.
      const partWaitsOnWhole =
        row.parent_card_id === null &&
        row.part_of_card_id !== null &&
        blocker.parent_card_id === row.part_of_card_id;
      if (!otherTopLevel && !partWaitsOnWhole) {
        return yield* boardError(
          "A task can wait on tasks of its own requirement or on another top-level card; a top-level card only on top-level cards.",
          { cardId: row.card_id },
        );
      }
    }
    const others = yield* sql<DepRow>`
      SELECT card_id, blocked_by_card_id FROM board_card_deps WHERE card_id <> ${row.card_id}
    `;
    const graph = new Map<string, Array<string>>();
    const link = (from: string, to: string) => {
      const list = graph.get(from) ?? [];
      list.push(to);
      graph.set(from, list);
    };
    for (const dep of others) link(dep.card_id, dep.blocked_by_card_id);
    // A requirement finishes only after its tasks, so it waits on each of them: a task waiting
    // on another requirement whose tasks wait back on it is a circle too.
    const children = yield* sql<{ card_id: string; parent_card_id: string }>`
      SELECT card_id, parent_card_id FROM board_cards WHERE parent_card_id IS NOT NULL
    `;
    for (const child of children) link(child.parent_card_id, child.card_id);
    if (wanted.some((blockerId) => dependsOn(graph, blockerId, row.card_id))) {
      return yield* boardError("That would make the cards wait on each other in a circle.", {
        cardId: row.card_id,
      });
    }
    yield* sql`DELETE FROM board_card_deps WHERE card_id = ${row.card_id}`;
    for (const blockerId of wanted) {
      yield* sql`
        INSERT INTO board_card_deps (card_id, blocked_by_card_id, created_at)
        VALUES (${row.card_id}, ${blockerId}, ${now})
      `;
    }
  });

  const newestSummary = (cardId: string) =>
    sql<SummaryRow>`
      SELECT * FROM board_card_summaries WHERE card_id = ${cardId}
      ORDER BY created_at DESC, rowid DESC LIMIT 1
    `.pipe(Effect.map((rows) => (rows[0] === undefined ? null : toSummary(rows[0]))));

  const insertSummary = Effect.fn("BoardService.insertSummary")(function* (input: {
    readonly cardId: string;
    readonly kind: "task" | "requirement";
    readonly author: BoardSummaryAuthor;
    readonly threadId: string | null;
    readonly summary: BoardSummaryInput;
    readonly now: string;
    readonly outputs?: ReadonlyArray<BoardSummaryOutput>;
    readonly facts?: BoardSummaryFacts | null;
  }) {
    const headline = clip(input.summary.headline.trim(), SUMMARY_HEADLINE_MAX);
    const decisions = yield* encodeDecisions(input.summary.decisions ?? []).pipe(Effect.orDie);
    const outputs = yield* encodeOutputs(
      input.outputs ??
        (input.summary.outputs ?? []).map((output) => ({
          path: output.path,
          title: output.title ?? "",
          doc: output.doc === true,
          exists: false,
        })),
    ).pipe(Effect.orDie);
    const facts =
      input.facts === undefined || input.facts === null
        ? null
        : yield* encodeFacts(input.facts).pipe(Effect.orDie);
    const summaryId = `summary:${yield* random.uuidV4().pipe(Effect.orDie)}`;
    yield* sql`
        INSERT INTO board_card_summaries (summary_id, card_id, kind, author, thread_id, headline, did,
          decisions, rejected, open_items, outputs, facts, created_at)
        VALUES (${summaryId}, ${input.cardId}, ${input.kind},
          ${input.author}, ${input.threadId}, ${headline}, ${input.summary.did},
          ${decisions}, ${input.summary.rejected ?? ""},
          ${input.summary.openItems ?? ""}, ${outputs}, ${facts}, ${input.now})
      `;
    yield* sql`
      UPDATE board_cards SET summary_headline = ${headline}, updated_at = ${input.now}
      WHERE card_id = ${input.cardId}
    `;
  });

  const threadActivity = (threadId: string) =>
    threads.getThreadShell(threadId as ThreadId).pipe(
      Effect.map((shell) =>
        shell === null || shell.deletedAt !== null ? ("idle" as const) : threadBoardActivity(shell),
      ),
      Effect.mapError((cause) => boardError("Could not read a card's thread.", { cause })),
    );

  /** Applies auto flow to one card inside a write. */
  const flowCard = Effect.fn("BoardService.flowCard")(function* (
    cardId: string,
    options: { readonly allowReview: boolean },
    now: string,
  ) {
    if (!(yield* readAutoFlow)) return;
    const row = yield* readCardRow(cardId);
    // A plan the user has not taken stays where it was proposed.
    if (row === null || row.draft !== 0) return;
    // A requirement with tasks follows its tasks, not its threads.
    if ((yield* liveTaskColumns(cardId)).length > 0) return;
    const links = yield* sql<ThreadRow>`
        SELECT thread_id, card_id FROM board_card_threads WHERE card_id = ${cardId}
      `;
    const activities = yield* Effect.forEach(links, (link) => threadActivity(link.thread_id));
    const next = autoFlowColumn(
      { column: isColumn(row.column_key) ? row.column_key : "todo", archivedAt: row.archived_at },
      activities,
      options,
    );
    if (next !== null) {
      yield* setColumn(cardId, next, now);
      yield* rollup(row.parent_card_id, now);
    }
  });

  const completeCard = Effect.fn("BoardService.completeCard")(function* (
    input: CompleteInput,
    now: string,
  ) {
    const row = yield* requireCard(input.cardId);
    if (row.archived_at !== null) {
      return yield* boardError("An archived card cannot be completed.", { cardId: input.cardId });
    }
    const tasks = yield* sql<CardRow>`
      SELECT * FROM board_cards
      WHERE parent_card_id = ${input.cardId} AND archived_at IS NULL
      ORDER BY created_at, rowid
    `;
    const kind = tasks.length > 0 ? ("requirement" as const) : ("task" as const);
    let summary = input.summary;
    let author = input.author;
    if (summary === undefined && kind === "requirement") {
      const gathered = yield* Effect.forEach(tasks, (task) =>
        newestSummary(task.card_id).pipe(
          Effect.map((found) => ({ title: task.title, summary: found })),
        ),
      );
      summary = gatherRequirementSummary(gathered);
      author = "system";
    }
    if (summary !== undefined) {
      // The thread it was done in: the one finishing it, else the card's newest.
      const threadId =
        input.threadId ??
        (yield* sql<{ thread_id: string }>`
          SELECT thread_id FROM board_card_threads WHERE card_id = ${input.cardId}
          ORDER BY attached_at DESC, rowid DESC LIMIT 1
        `)[0]?.thread_id ??
        null;
      const shell =
        threadId === null
          ? null
          : yield* threads
              .getThreadShell(threadId as ThreadId)
              .pipe(Effect.orElseSucceed(() => null));
      const facts: BoardSummaryFacts | null =
        kind === "requirement"
          ? null
          : {
              branch: shell?.branch ?? null,
              commits: input.git?.commits ?? [],
              diffStat: input.git?.diffStat ?? null,
              pullRequests: (shell?.pullRequests ?? []).map((pr) => ({
                number: pr.number,
                url: pr.url,
                state: pr.snapshot?.state ?? null,
              })),
              durationMs:
                row.started_at === null
                  ? null
                  : Math.max(0, Date.parse(now) - Date.parse(row.started_at)),
            };
      yield* insertSummary({
        cardId: input.cardId,
        kind,
        author,
        threadId,
        summary,
        now,
        facts,
        ...(input.outputs === undefined ? {} : { outputs: input.outputs }),
      });
    }
    yield* setColumn(input.cardId, "done", now);
    yield* rollup(row.parent_card_id, now);
  });

  const complete: BoardService["Service"]["complete"] = Effect.fn("BoardService.complete")(
    function* (input) {
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* write(completeCard(input, now));
      return yield* list();
    },
  );

  const cardSummaries: BoardService["Service"]["cardSummaries"] = Effect.fn(
    "BoardService.cardSummaries",
  )(
    function* (cardId) {
      const own = yield* sql<SummaryRow>`
        SELECT * FROM board_card_summaries WHERE card_id = ${cardId}
        ORDER BY created_at DESC, rowid DESC
      `;
      // Each task's newest summary, so a requirement reads as the story of its tasks.
      const tasks = yield* sql<SummaryRow>`
        SELECT s.* FROM board_card_summaries AS s
        JOIN board_cards AS c ON c.card_id = s.card_id AND c.parent_card_id = ${cardId}
        WHERE s.rowid = (
          SELECT latest.rowid FROM board_card_summaries AS latest
          WHERE latest.card_id = s.card_id
          ORDER BY latest.created_at DESC, latest.rowid DESC LIMIT 1
        )
        ORDER BY s.created_at DESC
      `;
      return { summaries: [...own, ...tasks].map(toSummary) };
    },
    NodeSqliteClient.readOnly,
    Effect.mapError((cause) => boardError("Could not read the card's summaries.", { cause })),
  );

  const setDocPaths: BoardService["Service"]["setDocPaths"] = (paths) =>
    paths.length === 0
      ? Effect.void
      : write(
          Effect.forEach(
            paths,
            (entry) =>
              sql`UPDATE board_cards SET doc_path = ${entry.docPath} WHERE card_id = ${entry.cardId}`,
            { discard: true },
          ),
        ).pipe(Effect.asVoid);

  const docsRebuilds: BoardService["Service"]["docsRebuilds"] = () => Stream.fromPubSub(rebuilds);

  const decisions: BoardService["Service"]["decisions"] = Effect.fn("BoardService.decisions")(
    function* () {
      // Each card's newest summary counts. A requirement's gathered summary repeats its tasks'
      // decisions, so only one the user wrote adds its own.
      const rows = yield* sql<SummaryRow>`
        SELECT s.* FROM board_card_summaries AS s
        WHERE s.rowid = (
          SELECT latest.rowid FROM board_card_summaries AS latest
          WHERE latest.card_id = s.card_id
          ORDER BY latest.created_at DESC, latest.rowid DESC LIMIT 1
        )
        AND NOT (s.kind = 'requirement' AND s.author = 'system')
        AND s.decisions <> '[]'
        ORDER BY s.created_at DESC, s.rowid DESC
        LIMIT ${DECISIONS_LIMIT}
      `;
      return {
        decisions: rows.flatMap((row) => {
          const summary = toSummary(row);
          return summary.decisions.map((entry) => ({
            summaryId: summary.summaryId,
            cardId: summary.cardId,
            threadId: summary.threadId,
            author: summary.author,
            decision: entry.decision,
            reason: entry.reason,
            createdAt: summary.createdAt,
          }));
        }),
      };
    },
    NodeSqliteClient.readOnly,
    Effect.mapError((cause) => boardError("Could not read the decisions.", { cause })),
  );

  const createCard = Effect.fn("BoardService.createCard")(function* (
    mutation: Extract<BoardMutation, { type: "card.create" }>,
    now: string,
    options: {
      readonly draft?: boolean;
      readonly addedBy?: "agent" | "user";
      readonly originCardId?: string | null;
      readonly steps?: ReadonlyArray<BoardTaskStep>;
    } = {},
  ) {
    const column = mutation.column ?? "todo";
    const steps =
      options.steps === undefined || options.steps.length === 0
        ? null
        : yield* encodeSteps(options.steps).pipe(
            Effect.mapError((cause) =>
              boardError("Could not save the steps.", { cardId: mutation.cardId, cause }),
            ),
          );
    if ((yield* readCardRow(mutation.cardId)) !== null) return;
    const parentId = mutation.parentCardId ?? null;
    let projectId = mutation.projectId ?? null;
    if (parentId !== null) {
      const parent = yield* requireCard(parentId);
      if (parent.parent_card_id !== null) {
        return yield* boardError(
          "Tasks cannot have tasks of their own; add it to the requirement instead.",
          { cardId: parentId },
        );
      }
      if (parent.archived_at !== null) {
        return yield* boardError("Restore the requirement before adding tasks to it.", {
          cardId: parentId,
        });
      }
      // A task works where its requirement does unless it says otherwise.
      if (mutation.projectId === undefined) {
        projectId = parent.project_id as ProjectId | null;
      }
    }
    const partOf = mutation.partOfCardId ?? null;
    if (partOf !== null) {
      if (parentId !== null) {
        return yield* boardError("A task cannot be a sub-requirement.", {
          cardId: mutation.cardId,
        });
      }
      yield* requireSubRequirementParent(partOf, mutation.cardId);
    }
    yield* sql`
      INSERT INTO board_cards (card_id, title, details, column_key, project_id, due_date,
        pinned, sort_order, side_task_id, created_at, updated_at, completed_at, archived_at,
        parent_card_id, executor, acceptance, started_at, draft, module_id, added_by,
        origin_card_id, steps, part_of_card_id)
      VALUES (${mutation.cardId}, ${mutation.title}, ${mutation.details ?? ""}, ${column},
        ${projectId}, ${mutation.dueDate ?? null},
        ${mutation.pinned === true ? 1 : 0}, NULL, ${mutation.sideTaskId ?? null},
        ${now}, ${now}, ${column === "done" ? now : null}, NULL,
        ${parentId}, ${mutation.executor ?? "agent"}, ${mutation.acceptance ?? ""},
        ${column === "todo" ? null : now}, ${options.draft === true ? 1 : 0},
        ${parentId === null ? (mutation.moduleId ?? null) : null}, ${options.addedBy ?? null},
        ${options.originCardId ?? null}, ${steps}, ${partOf})
    `;
    const blockedBy = mutation.blockedBy ?? [];
    if (blockedBy.length > 0) {
      yield* replaceDeps(yield* requireCard(mutation.cardId), blockedBy, now);
    }
    for (const threadId of mutation.threadIds ?? []) {
      yield* attach(mutation.cardId, threadId, now);
    }
    if ((mutation.threadIds ?? []).length > 0) {
      yield* flowCard(mutation.cardId, { allowReview: false }, now);
    }
    yield* rollup(parentId, now);
  });

  const addTasks: BoardService["Service"]["addTasks"] = Effect.fn("BoardService.addTasks")(
    function* (input) {
      const now = DateTime.formatIso(yield* DateTime.now);
      const ids = yield* Effect.forEach(input.tasks, () =>
        random.uuidV4().pipe(
          Effect.orDie,
          Effect.map((id) => BoardCardId.make(`card:${id}`)),
        ),
      );
      const byRef = new Map<string, BoardCardId>();
      input.tasks.forEach((task, index) => {
        const id = ids[index];
        if (task.ref !== undefined && id !== undefined) byRef.set(task.ref, id);
      });
      const resolve = (name: string) => byRef.get(name) ?? BoardCardId.make(name);
      yield* write(
        Effect.gen(function* () {
          const requirement = yield* requireCard(input.requirementId);
          // A requirement still waiting for the user takes new tasks into its plan.
          const draft = input.draft === true || requirement.draft !== 0;
          if (requirement.parent_card_id !== null) {
            return yield* boardError(
              "That card is a task; add the new task to its requirement instead.",
              { cardId: input.requirementId },
            );
          }
          // One plan waits per requirement: a new one takes the place of the last, never of tasks
          // the user already confirmed.
          if (input.replaceDrafts !== undefined && input.replaceDrafts !== false) {
            const drafts = yield* planCardsToDelete(input.requirementId);
            if (drafts.length === 0 && input.replaceDrafts === "required") {
              return yield* boardError(
                "That plan no longer waits for the user: they confirmed or turned it down. Tell the user before changing tasks already on the board.",
                { cardId: input.requirementId },
              );
            }
            yield* deleteCards(drafts);
          }
          const firstPart = input.tasks.findIndex((task) => task.subRequirement === true);
          if (firstPart !== -1) {
            yield* requireSubRequirementParent(input.requirementId, ids[firstPart] as string);
          }
          // In the plan's order, so the board lists them as planned; a sub-requirement comes
          // before its tasks.
          for (const [index, task] of input.tasks.entries()) {
            if (task.subRequirement === true) {
              if (task.partOf !== undefined) {
                return yield* boardError("A sub-requirement cannot be part of another one.");
              }
              yield* createCard(
                {
                  type: "card.create",
                  cardId: ids[index] as BoardCardId,
                  title: task.title as BoardCard["title"],
                  partOfCardId: input.requirementId,
                  projectId: requirement.project_id as ProjectId | null,
                  ...(task.details === undefined ? {} : { details: task.details }),
                  ...(task.acceptance === undefined ? {} : { acceptance: task.acceptance }),
                },
                now,
                {
                  draft,
                  ...(input.addedBy === undefined ? {} : { addedBy: input.addedBy }),
                },
              );
              continue;
            }
            const part = task.partOf === undefined ? undefined : byRef.get(task.partOf);
            if (
              task.partOf !== undefined &&
              (part === undefined ||
                input.tasks[ids.indexOf(part)]?.subRequirement !== true ||
                ids.indexOf(part) > index)
            ) {
              return yield* boardError(
                `“${task.title}” is part of “${task.partOf}”, which is no sub-requirement of this plan.`,
              );
            }
            yield* createCard(
              {
                type: "card.create",
                cardId: ids[index] as BoardCardId,
                title: task.title as BoardCard["title"],
                parentCardId: part ?? input.requirementId,
                ...(task.details === undefined ? {} : { details: task.details }),
                ...(task.acceptance === undefined ? {} : { acceptance: task.acceptance }),
                ...(task.executor === undefined ? {} : { executor: task.executor }),
              },
              now,
              {
                draft,
                ...(input.addedBy === undefined ? {} : { addedBy: input.addedBy }),
                originCardId: input.originCardId ?? null,
                steps: (task.steps ?? []).map((step) => ({
                  text: step.text,
                  status: "pending" as const,
                  ...(step.doneWhen === undefined ? {} : { doneWhen: step.doneWhen }),
                })),
              },
            );
          }
          // Links go in once every task exists, so a task may wait on one listed after it.
          for (const [index, task] of input.tasks.entries()) {
            const id = ids[index] as BoardCardId;
            if ((task.waitsOn ?? []).length > 0) {
              yield* replaceDeps(yield* requireCard(id), (task.waitsOn ?? []).map(resolve), now);
            }
          }
          for (const [index, task] of input.tasks.entries()) {
            const id = ids[index] as BoardCardId;
            for (const name of task.blocks ?? []) {
              const target = yield* requireCard(resolve(name));
              const current = (yield* sql<DepRow>`
                SELECT card_id, blocked_by_card_id FROM board_card_deps
                WHERE card_id = ${target.card_id}
              `).map((dep) => dep.blocked_by_card_id);
              yield* replaceDeps(target, [...current, id], now);
            }
          }
          yield* rollup(input.requirementId, now);
          for (const [index, task] of input.tasks.entries()) {
            if (task.subRequirement === true) yield* rollup(ids[index] as string, now);
          }
        }),
      );
      return ids;
    },
  );

  /** A requirement's planned sub-requirements that still wait for the user. */
  const draftParts = (requirementId: string) =>
    sql<{ card_id: string }>`
      SELECT card_id FROM board_cards
      WHERE part_of_card_id = ${requirementId} AND draft = 1 AND archived_at IS NULL
    `.pipe(Effect.map((rows) => rows.map((row) => row.card_id)));

  /**
   * What a requirement's plan waiting for the user holds: its draft tasks, its draft
   * sub-requirements, and their draft tasks.
   */
  const planCards = Effect.fn("BoardService.planCards")(function* (requirementId: string) {
    const tasks = (yield* sql<{ card_id: string }>`
      SELECT card_id FROM board_cards
      WHERE parent_card_id = ${requirementId} AND draft = 1 AND archived_at IS NULL
    `).map((row) => row.card_id);
    const parts = yield* draftParts(requirementId);
    const partTasks = yield* Effect.forEach(parts, (part) =>
      sql<{ card_id: string }>`
        SELECT card_id FROM board_cards
        WHERE parent_card_id = ${part} AND draft = 1 AND archived_at IS NULL
      `.pipe(Effect.map((rows) => rows.map((row) => row.card_id))),
    );
    return [...tasks, ...parts, ...partTasks.flat()];
  });

  /** A plan's cards with everything under its sub-requirements, for taking the plan away. */
  const planCardsToDelete = Effect.fn("BoardService.planCardsToDelete")(function* (
    requirementId: string,
  ) {
    const planned = yield* planCards(requirementId);
    const parts = yield* draftParts(requirementId);
    const under = yield* Effect.forEach(parts, (part) =>
      sql<{ card_id: string }>`SELECT card_id FROM board_cards WHERE parent_card_id = ${part}`.pipe(
        Effect.map((rows) => rows.map((row) => row.card_id)),
      ),
    );
    return [...new Set([...planned, ...under.flat()])];
  });

  /**
   * Refuses when the planned tasks are not the ones the user saw: an agent revised the plan
   * between the user reading it and deciding.
   */
  const samePlan = Effect.fn("BoardService.samePlan")(function* (
    requirementId: string,
    seen: ReadonlyArray<string> | undefined,
  ) {
    if (seen === undefined) return;
    const now = yield* planCards(requirementId);
    if (now.length !== seen.length || now.some((id) => !seen.includes(id))) {
      return yield* boardError("The plan changed since you looked at it. Look at it again.", {
        cardId: requirementId,
      });
    }
  });

  /** Removes cards with their threads' links, dependencies and summaries. */
  const deleteCards = (ids: ReadonlyArray<string>) =>
    Effect.forEach(
      ids,
      (id) =>
        Effect.gen(function* () {
          yield* sql`DELETE FROM board_card_threads WHERE card_id = ${id}`;
          yield* sql`DELETE FROM board_card_past_threads WHERE card_id = ${id}`;
          yield* sql`
            DELETE FROM board_card_deps WHERE card_id = ${id} OR blocked_by_card_id = ${id}
          `;
          yield* sql`DELETE FROM board_card_summaries WHERE card_id = ${id}`;
          yield* sql`DELETE FROM board_cards WHERE card_id = ${id}`;
          yield* sql`UPDATE board_cards SET part_of_card_id = NULL WHERE part_of_card_id = ${id}`;
        }),
      { discard: true },
    );

  const createDraftRequirement: BoardService["Service"]["createDraftRequirement"] = Effect.fn(
    "BoardService.createDraftRequirement",
  )(function* (input) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const cardId = BoardCardId.make(`card:${yield* random.uuidV4().pipe(Effect.orDie)}`);
    yield* write(
      createCard(
        {
          type: "card.create",
          cardId,
          title: input.title as BoardCard["title"],
          projectId: input.projectId,
          threadIds: [input.threadId],
        },
        now,
        { draft: true },
      ),
    );
    return cardId;
  });

  const upgradeToRequirement: BoardService["Service"]["upgradeToRequirement"] = Effect.fn(
    "BoardService.upgradeToRequirement",
  )(function* (cardId) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const taskId = BoardCardId.make(`card:${yield* random.uuidV4().pipe(Effect.orDie)}`);
    yield* write(
      Effect.gen(function* () {
        const row = yield* requireCard(cardId);
        if (row.parent_card_id !== null || row.archived_at !== null) {
          return yield* boardError("Only a live top-level card can take tasks.", { cardId });
        }
        if ((yield* liveTaskColumns(cardId)).length > 0) {
          return yield* boardError("That card already has tasks.", { cardId });
        }
        yield* createCard(
          {
            type: "card.create",
            cardId: taskId,
            title: row.title as BoardCard["title"],
            parentCardId: cardId,
            column: isColumn(row.column_key) ? row.column_key : "todo",
            executor: row.executor === "human" ? "human" : "agent",
            acceptance: row.acceptance,
          },
          now,
        );
        // The work so far is the first task's: when it began and ended, its threads, its summaries.
        yield* sql`
          UPDATE board_cards
          SET started_at = ${row.started_at}, completed_at = ${row.completed_at},
            summary_headline = ${row.summary_headline}, steps = ${row.steps}
          WHERE card_id = ${taskId}
        `;
        yield* sql`UPDATE board_card_threads SET card_id = ${taskId} WHERE card_id = ${cardId}`;
        yield* sql`UPDATE board_card_summaries SET card_id = ${taskId} WHERE card_id = ${cardId}`;
        yield* sql`
          UPDATE board_cards SET summary_headline = NULL, steps = NULL, updated_at = ${now}
          WHERE card_id = ${cardId}
        `;
        yield* rollup(cardId, now);
      }),
    );
    return taskId;
  });

  /** Threads on a card other than the given one; deleted threads no longer count. */
  const otherLiveThreads = (cardId: string, threadId: string | null) =>
    sql<{ thread_id: string }>`
      SELECT links.thread_id FROM board_card_threads AS links
      JOIN orchestration_v2_projection_threads AS threads
        ON threads.thread_id = links.thread_id AND threads.deleted_at IS NULL
      WHERE links.card_id = ${cardId} AND links.thread_id <> ${threadId ?? ""}
    `;

  /**
   * What a card still waits on: blockers not archived and not finished. A blocker with tasks is
   * finished when all its live tasks are done (`blockerHolds`).
   */
  const waitingOn = (cardId: string) =>
    sql<{ title: string }>`
      SELECT blocker.title FROM board_card_deps AS dep
      JOIN board_cards AS blocker ON blocker.card_id = dep.blocked_by_card_id
      WHERE (dep.card_id = ${cardId}
        OR dep.card_id = (SELECT parent_card_id FROM board_cards WHERE card_id = ${cardId}))
        AND blocker.archived_at IS NULL
        AND CASE
          WHEN EXISTS (
            SELECT 1 FROM board_cards AS task
            WHERE task.parent_card_id = blocker.card_id AND task.archived_at IS NULL
              AND task.draft = 0
          )
          THEN EXISTS (
            SELECT 1 FROM board_cards AS task
            WHERE task.parent_card_id = blocker.card_id AND task.archived_at IS NULL
              AND task.draft = 0 AND task.column_key <> 'done'
          )
          ELSE blocker.column_key <> 'done'
        END
    `;

  const claimTask: BoardService["Service"]["claimTask"] = Effect.fn("BoardService.claimTask")(
    function* (cardId) {
      const now = DateTime.formatIso(yield* DateTime.now);
      return yield* write(
        Effect.gen(function* () {
          const row = yield* readCardRow(cardId);
          if (
            row === null ||
            row.archived_at !== null ||
            row.draft !== 0 ||
            row.column_key !== "todo" ||
            row.parent_card_id === null
          ) {
            return false;
          }
          const requirement = yield* readCardRow(row.parent_card_id);
          // A sub-requirement follows the switch of the requirement it is part of.
          const whole =
            requirement?.part_of_card_id == null
              ? null
              : yield* readCardRow(requirement.part_of_card_id);
          if (
            requirement === null ||
            (requirement.auto_advance === 0 && whole?.auto_advance !== 1) ||
            requirement.archived_at !== null ||
            requirement.draft !== 0 ||
            requirement.column_key === "done"
          ) {
            return false;
          }
          if ((yield* otherLiveThreads(cardId, null)).length > 0) return false;
          if ((yield* waitingOn(cardId)).length > 0) return false;
          yield* setColumn(cardId, "doing", now);
          yield* rollup(row.parent_card_id, now);
          return true;
        }),
      );
    },
  );

  const releaseTask: BoardService["Service"]["releaseTask"] = Effect.fn("BoardService.releaseTask")(
    function* (cardId) {
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* write(
        Effect.gen(function* () {
          const row = yield* readCardRow(cardId);
          if (row === null || row.column_key !== "doing") return;
          if ((yield* otherLiveThreads(cardId, null)).length > 0) return;
          yield* setColumn(cardId, "todo", now);
          yield* rollup(row.parent_card_id, now);
        }),
      );
    },
  );

  const setSteps: BoardService["Service"]["setSteps"] = Effect.fn("BoardService.setSteps")(
    function* (cardId, steps) {
      return yield* write(
        Effect.gen(function* () {
          const row = yield* requireCard(cardId);
          if (row.archived_at !== null) {
            return yield* boardError("That card is archived.", { cardId });
          }
          // A step is known by its text, so a repeated one counts once; and one step is under
          // way at a time, so every view names the same one.
          const unique = steps
            .filter((step, index) => steps.findIndex((other) => other.text === step.text) === index)
            .map((step, index, list) =>
              step.status === "running" &&
              list.findIndex((other) => other.status === "running") !== index
                ? { ...step, status: "pending" as const }
                : step,
            );
          const previous = decodeSteps(row.steps);
          const merged = unique.map((step) => {
            const before = previous.find((other) => other.text === step.text);
            if (before === undefined) return step;
            return {
              ...step,
              ...(step.doneWhen === undefined && before.doneWhen !== undefined
                ? { doneWhen: before.doneWhen }
                : {}),
              ...(step.result === undefined && before.result !== undefined && step.status === "done"
                ? { result: before.result }
                : {}),
            };
          });
          const texts = new Set(unique.map((step) => step.text));
          const kept = previous.filter((step) => step.status === "done" && !texts.has(step.text));
          // Finished steps the list left out stay; none is dropped to make room.
          if (kept.length + merged.length > MAX_TASK_STEPS) {
            return yield* boardError(
              `A task holds at most ${MAX_TASK_STEPS} steps, and ${kept.length} finished ones are kept besides this list. Merge steps, or add the rest as a task with board_add_task.`,
              { cardId },
            );
          }
          const next = [...kept, ...merged];
          const encoded = yield* encodeSteps(next).pipe(
            Effect.mapError((cause) => boardError("Could not save the steps.", { cardId, cause })),
          );
          // Progress, not an edit: updated_at stays, so the document library does not rewrite.
          yield* sql`UPDATE board_cards SET steps = ${encoded} WHERE card_id = ${cardId}`;
          return next;
        }),
      );
    },
  );

  const startTask: BoardService["Service"]["startTask"] = Effect.fn("BoardService.startTask")(
    function* (input) {
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* write(
        Effect.gen(function* () {
          const row = yield* requireCard(input.cardId);
          if (row.archived_at !== null || row.column_key === "done") {
            return yield* boardError("That task is already done or archived.", {
              cardId: input.cardId,
            });
          }
          if (row.draft !== 0) {
            return yield* boardError("That task is in a plan the user has not confirmed yet.", {
              cardId: input.cardId,
            });
          }
          if ((yield* liveTaskColumns(input.cardId)).length > 0) {
            return yield* boardError("That card is a requirement; start one of its tasks.", {
              cardId: input.cardId,
            });
          }
          if ((yield* otherLiveThreads(input.cardId, input.threadId)).length > 0) {
            return yield* boardError("Another thread is already on that task.", {
              cardId: input.cardId,
            });
          }
          const waiting = yield* waitingOn(input.cardId);
          if (waiting.length > 0) {
            return yield* boardError(
              `That task waits on ${waiting.map((entry) => `"${entry.title}"`).join(", ")}.`,
              { cardId: input.cardId },
            );
          }
          yield* attach(input.cardId, input.threadId, now);
          if (row.parent_card_id !== null) yield* claimHome(row.parent_card_id, input.threadId);
          if (row.column_key !== "doing") yield* setColumn(input.cardId, "doing", now);
          else
            yield* sql`UPDATE board_cards SET updated_at = ${now} WHERE card_id = ${input.cardId}`;
          yield* rollup(row.parent_card_id, now);
        }),
      );
      return yield* list();
    },
  );

  const taskPrompt: BoardService["Service"]["taskPrompt"] = Effect.fn("BoardService.taskPrompt")(
    function* (cardId, options = {}) {
      const { cards } = yield* list();
      const task = cards.find((card) => card.id === cardId);
      if (task === undefined) return yield* boardError("The card was not found.", { cardId });
      const requirement = cards.find((card) => card.id === task.parentCardId) ?? null;
      const byId = new Map(cards.map((card) => [card.id, card]));
      const waitedOn = new Set(blockersOf(task, byId));
      const upstream = yield* Effect.forEach(
        cards.filter((card) => waitedOn.has(card.id)),
        (card) =>
          Effect.gen(function* () {
            const summary = yield* newestSummary(card.id);
            const parts = cards.filter(
              (entry) =>
                entry.parentCardId === card.id && entry.archivedAt === null && !entry.draft,
            );
            // Another requirement, finished but not yet accepted, has no summary of its own yet:
            // its tasks' newest ones say what came of it.
            const partSummaries =
              summary === null && parts.length > 0
                ? (yield* Effect.forEach(parts, (part) => newestSummary(part.id))).filter(
                    (entry): entry is BoardCardSummary => entry !== null,
                  )
                : [];
            return {
              title: card.title,
              headline:
                summary?.headline ??
                card.summaryHeadline ??
                (partSummaries.length > 0
                  ? partSummaries.map((entry) => entry.headline).join("; ")
                  : null),
              decisions: summary?.decisions ?? partSummaries.flatMap((entry) => entry.decisions),
              openItems:
                summary?.openItems ??
                partSummaries
                  .map((entry) => entry.openItems.trim())
                  .filter((text) => text.length > 0)
                  .join("\n"),
              branch: options.upstreamBranches?.get(card.id) ?? null,
            };
          }).pipe(
            Effect.mapError((cause) => boardError("Could not read a summary.", { cardId, cause })),
          ),
      );
      // Later tasks that start in worktrees of their own only see what this one commits.
      const feedsWorktrees =
        requirement?.taskWorkspace === "worktree" &&
        cards.some((card) => card.archivedAt === null && card.blockedBy.includes(task.id));
      return boardTaskPrompt(task, requirement, upstream, {
        startsFrom: options.startsFrom ?? null,
        commitFirst: options.commitFirst === true || feedsWorktrees,
      });
    },
  );

  const mutate: BoardService["Service"]["mutate"] = Effect.fn("BoardService.mutate")(
    function* (mutation) {
      const now = DateTime.formatIso(yield* DateTime.now);
      switch (mutation.type) {
        case "card.create": {
          yield* write(createCard(mutation, now));
          break;
        }
        case "card.update": {
          yield* write(
            Effect.gen(function* () {
              const row = yield* requireCard(mutation.cardId);
              const partOf =
                mutation.partOfCardId === undefined ? row.part_of_card_id : mutation.partOfCardId;
              if (partOf !== null && partOf !== row.part_of_card_id) {
                if (row.parent_card_id !== null) {
                  return yield* boardError("A task cannot be a sub-requirement.", {
                    cardId: mutation.cardId,
                  });
                }
                const parts = yield* sql<{ card_id: string }>`
                  SELECT card_id FROM board_cards WHERE part_of_card_id = ${mutation.cardId}
                `;
                if (parts.length > 0) {
                  return yield* boardError(
                    "That requirement has sub-requirements of its own; sub-requirements go one level deep.",
                    { cardId: mutation.cardId },
                  );
                }
                yield* requireSubRequirementParent(partOf, mutation.cardId);
              }
              const steps =
                mutation.steps === undefined
                  ? row.steps
                  : mutation.steps.length === 0
                    ? null
                    : yield* encodeSteps(mutation.steps).pipe(
                        Effect.mapError((cause) =>
                          boardError("Could not save the steps.", {
                            cardId: mutation.cardId,
                            cause,
                          }),
                        ),
                      );
              yield* sql`
                UPDATE board_cards SET
                  title = ${mutation.title ?? row.title},
                  details = ${mutation.details ?? row.details},
                  project_id = ${mutation.projectId === undefined ? row.project_id : mutation.projectId},
                  due_date = ${mutation.dueDate === undefined ? row.due_date : mutation.dueDate},
                  pinned = ${mutation.pinned === undefined ? row.pinned : mutation.pinned ? 1 : 0},
                  executor = ${mutation.executor ?? row.executor},
                  acceptance = ${mutation.acceptance ?? row.acceptance},
                  auto_advance = ${mutation.autoAdvance === undefined ? row.auto_advance : mutation.autoAdvance ? 1 : 0},
                  task_workspace = ${mutation.taskWorkspace ?? row.task_workspace},
                  start_date = ${mutation.startDate === undefined ? row.start_date : mutation.startDate},
                  module_id = ${mutation.moduleId === undefined ? row.module_id : mutation.moduleId},
                  steps = ${steps},
                  home_thread_id = ${mutation.homeThreadId === undefined ? row.home_thread_id : mutation.homeThreadId},
                  part_of_card_id = ${partOf},
                  updated_at = ${now}
                WHERE card_id = ${mutation.cardId}
              `;
            }),
          );
          break;
        }
        case "card.move": {
          yield* write(
            Effect.gen(function* () {
              const row = yield* requireCard(mutation.cardId);
              if (row.column_key !== mutation.column) {
                yield* setColumn(mutation.cardId, mutation.column, now);
                yield* rollup(row.parent_card_id, now);
              }
              const ordered = mutation.orderedCardIds ?? [];
              for (const [index, cardId] of ordered.entries()) {
                yield* sql`
                  UPDATE board_cards SET sort_order = ${index}
                  WHERE card_id = ${cardId} AND column_key = ${mutation.column}
                `;
              }
            }),
          );
          break;
        }
        case "card.attachThread": {
          yield* write(
            Effect.gen(function* () {
              const row = yield* requireCard(mutation.cardId);
              yield* attach(mutation.cardId, mutation.threadId, now);
              yield* sql`UPDATE board_cards SET updated_at = ${now} WHERE card_id = ${mutation.cardId}`;
              if (row.parent_card_id !== null)
                yield* claimHome(row.parent_card_id, mutation.threadId);
              // A running thread brings its card along; one that already stopped leaves it be.
              yield* flowCard(mutation.cardId, { allowReview: false }, now);
            }),
          );
          break;
        }
        case "card.detachThread": {
          yield* write(sql`
            DELETE FROM board_card_threads
            WHERE thread_id = ${mutation.threadId} AND card_id = ${mutation.cardId}
          `);
          break;
        }
        case "card.archive":
        case "card.restore": {
          yield* write(
            Effect.gen(function* () {
              const row = yield* requireCard(mutation.cardId);
              const archiving = mutation.type === "card.archive";
              if (archiving === (row.archived_at !== null)) return;
              yield* sql`
                UPDATE board_cards
                SET archived_at = ${archiving ? now : null}, updated_at = ${now}
                WHERE card_id = ${mutation.cardId}
              `;
              // A requirement takes its tasks along; restoring brings back the ones that went with it.
              if (archiving) {
                yield* sql`
                  UPDATE board_cards SET archived_at = ${now}, updated_at = ${now}
                  WHERE parent_card_id = ${mutation.cardId} AND archived_at IS NULL
                `;
              } else if (row.archived_at !== null) {
                yield* sql`
                  UPDATE board_cards SET archived_at = NULL, updated_at = ${now}
                  WHERE parent_card_id = ${mutation.cardId} AND archived_at = ${row.archived_at}
                `;
              }
              yield* rollup(row.parent_card_id, now);
            }),
          );
          break;
        }
        case "card.delete": {
          yield* write(
            Effect.gen(function* () {
              const row = yield* requireCard(mutation.cardId);
              // A planned task the user has not taken yet goes without archiving first.
              if (row.archived_at === null && row.draft === 0) {
                return yield* boardError("Only an archived card can be deleted.", {
                  cardId: mutation.cardId,
                });
              }
              const taskIds = (yield* sql<{ card_id: string }>`
                SELECT card_id FROM board_cards WHERE parent_card_id = ${mutation.cardId}
              `).map((task) => task.card_id);
              yield* deleteCards([mutation.cardId, ...taskIds]);
              yield* rollup(row.parent_card_id, now);
            }),
          );
          break;
        }
        case "card.setDeps": {
          yield* write(
            Effect.gen(function* () {
              const row = yield* requireCard(mutation.cardId);
              yield* replaceDeps(row, mutation.blockedBy, now);
              yield* sql`UPDATE board_cards SET updated_at = ${now} WHERE card_id = ${mutation.cardId}`;
            }),
          );
          break;
        }
        case "card.complete": {
          yield* write(
            completeCard(
              {
                cardId: mutation.cardId,
                summary: mutation.summary,
                author: "user",
                threadId: null,
              },
              now,
            ),
          );
          break;
        }
        case "docs.setDir": {
          // "~" is the user's home; anything else must be a full path, since the server's own
          // working directory means nothing to the user.
          const typed = mutation.dir?.trim() ?? null;
          const dir =
            typed === null || typed.length === 0
              ? null
              : typed === "~" || /^~[\\/]/.test(typed)
                ? path.join(NodeOS.homedir(), typed.slice(1))
                : typed;
          if (dir !== null && !path.isAbsolute(dir)) {
            return yield* boardError("Use a full folder path, such as ~/board-docs.");
          }
          yield* write(
            dir === null
              ? sql`DELETE FROM board_prefs WHERE pref_key = ${DOCS_DIR_PREF}`
              : sql`
                  INSERT INTO board_prefs (pref_key, value)
                  VALUES (${DOCS_DIR_PREF}, ${path.resolve(dir)})
                  ON CONFLICT (pref_key) DO UPDATE SET value = excluded.value
                `,
          );
          yield* PubSub.publish(rebuilds, undefined);
          break;
        }
        case "docs.rebuild": {
          yield* PubSub.publish(rebuilds, undefined);
          break;
        }
        case "card.sendBack": {
          yield* write(
            Effect.gen(function* () {
              const row = yield* requireCard(mutation.cardId);
              if (row.archived_at !== null) {
                return yield* boardError("Restore the card before sending it back.", {
                  cardId: mutation.cardId,
                });
              }
              // With no thread on it any more, nothing would pick it up in doing: it waits to be
              // started again, by the requirement's thread or the user.
              const working = (yield* otherLiveThreads(mutation.cardId, null)).length > 0;
              const column = working || row.parent_card_id === null ? "doing" : "todo";
              if (row.column_key !== column) yield* setColumn(mutation.cardId, column, now);
              yield* rollup(row.parent_card_id, now);
            }),
          );
          break;
        }
        case "card.undoAdd": {
          yield* write(
            Effect.gen(function* () {
              const row = yield* requireCard(mutation.cardId);
              const threads = yield* sql<{ thread_id: string }>`
                SELECT thread_id FROM board_card_threads WHERE card_id = ${mutation.cardId}
              `;
              if (row.added_by !== "agent") {
                return yield* boardError("Only a task an agent added can be taken back.", {
                  cardId: mutation.cardId,
                });
              }
              if (row.column_key !== "todo" || threads.length > 0 || row.started_at !== null) {
                return yield* boardError("That task has started; archive it instead.", {
                  cardId: mutation.cardId,
                });
              }
              yield* deleteCards([mutation.cardId]);
              yield* rollup(row.parent_card_id, now);
            }),
          );
          break;
        }
        case "plan.confirm": {
          yield* write(
            Effect.gen(function* () {
              yield* requireCard(mutation.cardId);
              yield* samePlan(mutation.cardId, mutation.taskIds);
              yield* sql`
                UPDATE board_cards SET draft = 0, updated_at = ${now}
                WHERE (card_id = ${mutation.cardId} OR parent_card_id = ${mutation.cardId})
                  AND draft = 1 AND archived_at IS NULL
              `;
              // Its sub-requirements and their tasks come with it.
              for (const part of yield* draftParts(mutation.cardId)) {
                yield* sql`
                  UPDATE board_cards SET draft = 0, updated_at = ${now}
                  WHERE (card_id = ${part} OR parent_card_id = ${part})
                    AND draft = 1 AND archived_at IS NULL
                `;
                yield* rollup(part, now);
              }
              yield* rollup(mutation.cardId, now);
            }),
          );
          break;
        }
        case "plan.reject": {
          yield* write(
            Effect.gen(function* () {
              const row = yield* requireCard(mutation.cardId);
              yield* samePlan(mutation.cardId, mutation.taskIds);
              if (row.draft !== 0) {
                // A draft requirement goes with all of its tasks and planned sub-requirements.
                const tasks = (yield* sql<{ card_id: string }>`
                  SELECT card_id FROM board_cards WHERE parent_card_id = ${mutation.cardId}
                `).map((task) => task.card_id);
                yield* deleteCards([
                  mutation.cardId,
                  ...tasks,
                  ...(yield* planCardsToDelete(mutation.cardId)),
                ]);
              } else {
                yield* deleteCards(yield* planCardsToDelete(mutation.cardId));
                yield* rollup(mutation.cardId, now);
              }
            }),
          );
          break;
        }
        case "module.create": {
          yield* write(sql`
            INSERT INTO board_modules (module_id, name, color, template, sort_order, created_at)
            VALUES (${mutation.moduleId}, ${mutation.name}, ${mutation.color ?? null},
              ${mutation.template ?? "general"}, NULL, ${now})
            ON CONFLICT (module_id) DO NOTHING
          `);
          break;
        }
        case "module.update": {
          yield* write(
            Effect.gen(function* () {
              const [module] = yield* sql<ModuleRow>`
                SELECT * FROM board_modules WHERE module_id = ${mutation.moduleId}
              `;
              if (module === undefined) return yield* boardError("The module was not found.");
              yield* sql`
                UPDATE board_modules SET
                  name = ${mutation.name ?? module.name},
                  template = ${mutation.template ?? module.template},
                  color = ${mutation.color === undefined ? module.color : mutation.color}
                WHERE module_id = ${mutation.moduleId}
              `;
            }),
          );
          break;
        }
        case "module.archive":
        case "module.restore": {
          yield* write(sql`
            UPDATE board_modules
            SET archived_at = ${mutation.type === "module.archive" ? now : null}
            WHERE module_id = ${mutation.moduleId}
          `);
          break;
        }
        case "board.setBrief": {
          yield* write(
            Effect.gen(function* () {
              yield* sql`
                INSERT INTO board_prefs (pref_key, value)
                VALUES (${BRIEF_PREF}, ${mutation.enabled ? "true" : "false"})
                ON CONFLICT (pref_key) DO UPDATE SET value = excluded.value
              `;
              if (mutation.time !== undefined) {
                yield* sql`
                  INSERT INTO board_prefs (pref_key, value) VALUES (${BRIEF_TIME_PREF}, ${mutation.time})
                  ON CONFLICT (pref_key) DO UPDATE SET value = excluded.value
                `;
              }
            }),
          );
          break;
        }
        case "board.setAutoFlow": {
          yield* write(sql`
            INSERT INTO board_prefs (pref_key, value)
            VALUES (${AUTO_FLOW_PREF}, ${mutation.enabled ? "true" : "false"})
            ON CONFLICT (pref_key) DO UPDATE SET value = excluded.value
          `);
          break;
        }
      }
      return yield* list();
    },
  );

  const cardIdForThread = (threadId: ThreadId) =>
    sql<ThreadRow>`
      SELECT thread_id, card_id FROM board_card_threads WHERE thread_id = ${threadId}
    `.pipe(Effect.map((rows) => rows[0]?.card_id ?? null));

  const syncThread: BoardService["Service"]["syncThread"] = Effect.fn("BoardService.syncThread")(
    function* (threadId) {
      const cardId = yield* cardIdForThread(threadId).pipe(
        Effect.mapError((cause) => boardError("Could not read the board.", { cause })),
      );
      if (cardId === null) return;
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* write(flowCard(cardId, { allowReview: true }, now));
    },
  );

  const cardForThread: BoardService["Service"]["cardForThread"] = Effect.fn(
    "BoardService.cardForThread",
  )(
    function* (threadId) {
      const cardId = yield* cardIdForThread(threadId);
      if (cardId === null) return null;
      const board = yield* readBoard;
      return board.cards.find((card) => card.id === cardId) ?? null;
    },
    Effect.mapError((cause) => boardError("Could not read the board.", { cause })),
  );

  return BoardService.of({
    list,
    subscribeList,
    mutate,
    syncThread,
    cardForThread,
    cardSummaries,
    decisions,
    setDocPaths,
    docsRebuilds,
    createDraftRequirement,
    upgradeToRequirement,
    complete,
    addTasks,
    startTask,
    claimTask,
    claimHome: Effect.fn("BoardService.claimHome")(function* (requirementId, threadId) {
      yield* write(claimHome(requirementId, threadId));
    }),
    releaseTask,
    setSteps,
    taskPrompt,
  });
});

export const layer = Layer.effect(BoardService, make);
