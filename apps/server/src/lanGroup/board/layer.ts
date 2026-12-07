import {
  LanGroupDraft,
  LanGroupDraftId,
  LanGroupError,
  type LanGroupEvent,
  type LanGroupId,
  LanGroupTask,
  LanGroupTaskId,
  LanGroupTaskProgress,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { LanGroupBoard, type LanGroupBoardCaller } from "../ports/LanGroupBoard.ts";
import { LanGroupBus } from "../ports/LanGroupBus.ts";
import {
  columnForStage,
  draftProblem,
  isAiWork,
  isPersonWork,
  isUnderReview,
  mergeLateProgress,
  readyAiTasks,
  settleReviews,
  waitsMet,
} from "./rules.ts";
import { ensureLanGroupBoardSchema } from "./schema.ts";

/**
 * Board line ③ (群看板与验收): drafts, tasks, dependencies and reviews of the groups this machine
 * hosts, in the shared SQLite. Every change is one transaction and is published through
 * LanGroupBus after it commits.
 */
const TaskRow = Schema.Struct({
  task_id: LanGroupTask.fields.id,
  group_id: LanGroupTask.fields.groupId,
  requirement: LanGroupTask.fields.requirement,
  draft_id: LanGroupTask.fields.draftId,
  title: LanGroupTask.fields.title,
  details: LanGroupTask.fields.details,
  acceptance_criteria: Schema.fromJsonString(LanGroupTask.fields.acceptanceCriteria),
  kind: LanGroupTask.fields.kind,
  assignee: Schema.fromJsonString(LanGroupTask.fields.assignee),
  waits_on: Schema.fromJsonString(LanGroupTask.fields.waitsOn),
  reviews: Schema.fromJsonString(LanGroupTask.fields.reviews),
  column_key: LanGroupTask.fields.column,
  requested_by: LanGroupTask.fields.requestedBy,
  round_no: LanGroupTask.fields.round,
  return_reason: LanGroupTask.fields.returnReason,
  progress: Schema.NullOr(Schema.fromJsonString(LanGroupTaskProgress)),
  source_message_id: LanGroupTask.fields.sourceMessageId,
  created_at: LanGroupTask.fields.createdAt,
  updated_at: LanGroupTask.fields.updatedAt,
  completed_at: LanGroupTask.fields.completedAt,
});

const DraftRow = Schema.Struct({
  draft_id: LanGroupDraft.fields.id,
  group_id: LanGroupTask.fields.groupId,
  title: LanGroupDraft.fields.title,
  requested_by: LanGroupDraft.fields.requestedBy,
  source_message_id: LanGroupDraft.fields.sourceMessageId,
  tasks: Schema.fromJsonString(LanGroupDraft.fields.tasks),
  status: LanGroupDraft.fields.status,
  created_at: LanGroupDraft.fields.createdAt,
});

const decodeTaskRows = Schema.decodeUnknownEffect(Schema.Array(TaskRow));
const encodeTaskRow = Schema.encodeEffect(TaskRow);
const decodeDraftRows = Schema.decodeUnknownEffect(Schema.Array(DraftRow));
const encodeDraftRow = Schema.encodeEffect(DraftRow);

const toTask = (row: typeof TaskRow.Type): LanGroupTask => ({
  id: row.task_id,
  groupId: row.group_id,
  requirement: row.requirement,
  draftId: row.draft_id,
  title: row.title,
  details: row.details,
  acceptanceCriteria: row.acceptance_criteria,
  kind: row.kind,
  assignee: row.assignee,
  waitsOn: row.waits_on,
  reviews: row.reviews,
  column: row.column_key,
  requestedBy: row.requested_by,
  round: row.round_no,
  returnReason: row.return_reason,
  progress: row.progress,
  sourceMessageId: row.source_message_id,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  completedAt: row.completed_at,
});

const toTaskRow = (task: LanGroupTask): typeof TaskRow.Type => ({
  task_id: task.id,
  group_id: task.groupId,
  requirement: task.requirement,
  draft_id: task.draftId,
  title: task.title,
  details: task.details,
  acceptance_criteria: task.acceptanceCriteria,
  kind: task.kind,
  assignee: task.assignee,
  waits_on: task.waitsOn,
  reviews: task.reviews,
  column_key: task.column,
  requested_by: task.requestedBy,
  round_no: task.round,
  return_reason: task.returnReason,
  progress: task.progress,
  source_message_id: task.sourceMessageId,
  created_at: task.createdAt,
  updated_at: task.updatedAt,
  completed_at: task.completedAt,
});

const toDraft = (row: typeof DraftRow.Type): LanGroupDraft => ({
  id: row.draft_id,
  title: row.title,
  requestedBy: row.requested_by,
  sourceMessageId: row.source_message_id,
  tasks: row.tasks,
  status: row.status,
  createdAt: row.created_at,
});

type BoardFailure = LanGroupError | SqlError.SqlError | Schema.SchemaError;

const boardError = (
  code: "not-found" | "forbidden" | "invalid" | "conflict" | "unavailable",
  message: string,
) => new LanGroupError({ message, code });

/** What one change decides: tasks it changes or adds, and the draft it settles, if any. */
interface BoardDecision {
  readonly tasks: ReadonlyArray<LanGroupTask>;
  readonly draft?: LanGroupDraft;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* ensureLanGroupBoardSchema.pipe(Effect.orDie);
  const bus = yield* LanGroupBus;
  const random = yield* SecureRandom.SecureRandom;
  const writes = yield* Semaphore.make(1);

  const newId = (prefix: string) =>
    random.uuidV4().pipe(
      Effect.orDie,
      Effect.map((uuid) => `${prefix}:${uuid}`),
    );
  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  // Storage faults reach callers as a plain LanGroupError; the cause goes to the log.
  const storage = <A, R>(effect: Effect.Effect<A, BoardFailure, R>) =>
    effect.pipe(
      Effect.catchTags({
        SqlError: (cause) =>
          Effect.logError("LAN group board storage failed", cause).pipe(
            Effect.andThen(Effect.fail(new LanGroupError({ message: "The group board failed." }))),
          ),
        SchemaError: (cause) =>
          Effect.logError("LAN group board holds an unreadable row", cause).pipe(
            Effect.andThen(Effect.fail(new LanGroupError({ message: "The group board failed." }))),
          ),
      }),
    );

  const readTasks = (groupId: LanGroupId) =>
    sql`
      SELECT * FROM lan_group_tasks WHERE group_id = ${groupId} ORDER BY created_at, rowid
    `.pipe(
      Effect.flatMap(decodeTaskRows),
      Effect.map((rows) => rows.map(toTask)),
    );

  const readDrafts = (groupId: LanGroupId) =>
    sql`
      SELECT * FROM lan_group_drafts WHERE group_id = ${groupId} ORDER BY created_at, rowid
    `.pipe(
      Effect.flatMap(decodeDraftRows),
      Effect.map((rows) => rows.map(toDraft)),
    );

  const insertTask = (task: LanGroupTask) =>
    encodeTaskRow(toTaskRow(task)).pipe(
      Effect.flatMap((row) => sql`INSERT INTO lan_group_tasks ${sql.insert(row)}`),
    );

  // Only what the rules change after a task is made.
  const updateTask = (task: LanGroupTask) =>
    encodeTaskRow(toTaskRow(task)).pipe(
      Effect.flatMap(
        (row) => sql`
          UPDATE lan_group_tasks
          SET column_key = ${row.column_key}, round_no = ${row.round_no},
            return_reason = ${row.return_reason}, progress = ${row.progress},
            updated_at = ${row.updated_at}, completed_at = ${row.completed_at}
          WHERE task_id = ${row.task_id}
        `,
      ),
    );

  const memberIds = (groupId: LanGroupId) =>
    bus
      .listMembers(groupId)
      .pipe(Effect.map((members) => new Set<string>(members.map((member) => member.id))));

  // Delivery that fails briefly is tried again; a command that still fails can be sent again,
  // and one that finds its change already made sends that state out again.
  const publish = (groupId: LanGroupId, event: LanGroupEvent) =>
    bus
      .publish(groupId, event)
      .pipe(Effect.retry({ schedule: Schedule.exponential("50 millis"), times: 3 }));

  /**
   * One change to a group's board: `decide` sees the group's tasks inside the transaction and
   * returns what it changes; review tasks then move to where they belong. The change goes out
   * after it commits and before the next one starts, so members get changes in saved order.
   * Returns every task as it is after the change.
   */
  const commit = Effect.fn("LanGroupBoard.commit")(function* (
    groupId: LanGroupId,
    decide: (
      tasks: ReadonlyArray<LanGroupTask>,
      now: string,
    ) => Effect.Effect<BoardDecision, BoardFailure>,
  ) {
    return yield* writes.withPermit(
      Effect.gen(function* () {
        const now = yield* nowIso;
        const { changed, draft, after } = yield* storage(
          sql.withTransaction(
            Effect.gen(function* () {
              const tasks = yield* readTasks(groupId);
              const decision = yield* decide(tasks, now);
              const changed = settleReviews(tasks, decision.tasks, now);
              const known = new Set<string>(tasks.map((task) => task.id));
              for (const task of changed) {
                if (known.has(task.id)) yield* updateTask(task);
                else yield* insertTask(task);
              }
              if (decision.draft !== undefined) {
                yield* sql`
                UPDATE lan_group_drafts SET status = ${decision.draft.status}
                WHERE draft_id = ${decision.draft.id}
              `;
              }
              const after = new Map<string, LanGroupTask>(tasks.map((task) => [task.id, task]));
              for (const task of changed) after.set(task.id, task);
              return { changed, draft: decision.draft, after };
            }),
          ),
        );
        if (draft !== undefined) yield* publish(groupId, { type: "draft.upserted", draft });
        for (const task of changed) yield* publish(groupId, { type: "task.upserted", task });
        return after;
      }),
    );
  });

  const requireTask = (tasks: ReadonlyArray<LanGroupTask>, taskId: LanGroupTaskId) => {
    const task = tasks.find((entry) => entry.id === taskId);
    return task === undefined
      ? Effect.fail(boardError("not-found", "The task is not on the group board."))
      : Effect.succeed(task);
  };

  const readDraft = (groupId: LanGroupId, draftId: LanGroupDraftId) =>
    sql`
      SELECT * FROM lan_group_drafts WHERE group_id = ${groupId} AND draft_id = ${draftId}
    `.pipe(
      Effect.flatMap(decodeDraftRows),
      Effect.flatMap((rows) =>
        rows[0] === undefined
          ? Effect.fail(boardError("not-found", "The task draft was not found."))
          : Effect.succeed(toDraft(rows[0])),
      ),
    );

  const confirmDraft = Effect.fn("LanGroupBoard.confirmDraft")(function* (
    groupId: LanGroupId,
    draftId: LanGroupDraftId,
  ) {
    const members = yield* memberIds(groupId);
    yield* commit(groupId, (current, now) =>
      Effect.gen(function* () {
        const draft = yield* readDraft(groupId, draftId);
        // Confirming again sends out what the first confirmation put on the board, in case
        // delivering it failed.
        if (draft.status === "confirmed") {
          return { tasks: current.filter((task) => task.draftId === draft.id), draft };
        }
        if (draft.status === "discarded") {
          return yield* boardError("conflict", "The task draft was discarded.");
        }
        const problem = draftProblem(draft.tasks, members);
        if (problem !== null) return yield* boardError("invalid", problem);
        const ids = new Map<string, LanGroupTaskId>();
        for (const entry of draft.tasks) {
          ids.set(entry.ref, LanGroupTaskId.make(yield* newId("task")));
        }
        const idOf = (ref: string) => ids.get(ref) as LanGroupTaskId;
        const tasks = draft.tasks.map((entry): LanGroupTask => ({
          id: idOf(entry.ref),
          groupId,
          requirement: draft.title,
          draftId: draft.id,
          title: entry.title,
          details: entry.details,
          acceptanceCriteria: entry.acceptanceCriteria,
          kind: entry.kind,
          assignee: entry.assignee,
          waitsOn: entry.waitsOn.map(idOf),
          reviews: entry.reviews.map(idOf),
          column: "todo",
          requestedBy: draft.requestedBy,
          round: 0,
          returnReason: null,
          progress: null,
          sourceMessageId: draft.sourceMessageId,
          createdAt: now,
          updatedAt: now,
          completedAt: null,
        }));
        return { tasks, draft: { ...draft, status: "confirmed" as const } };
      }),
    );
  });

  const discardDraft = Effect.fn("LanGroupBoard.discardDraft")(function* (
    groupId: LanGroupId,
    draftId: LanGroupDraftId,
  ) {
    yield* commit(groupId, () =>
      Effect.gen(function* () {
        const draft = yield* readDraft(groupId, draftId);
        if (draft.status === "discarded") return { tasks: [], draft };
        if (draft.status === "confirmed") {
          return yield* boardError("conflict", "The task draft is already on the board.");
        }
        return { tasks: [], draft: { ...draft, status: "discarded" as const } };
      }),
    );
  });

  const completeTask = Effect.fn("LanGroupBoard.completeTask")(function* (
    caller: LanGroupBoardCaller,
    taskId: LanGroupTaskId,
  ) {
    yield* commit(caller.groupId, (tasks, now) =>
      Effect.gen(function* () {
        const task = yield* requireTask(tasks, taskId);
        if (!isPersonWork(task)) {
          return yield* boardError("invalid", "Only a person's own task is completed by hand.");
        }
        if (task.assignee.type !== "member" || task.assignee.memberId !== caller.memberId) {
          return yield* boardError("forbidden", "Only the person the task is for can complete it.");
        }
        if (task.column === "done") return { tasks: [task] };
        if (!waitsMet(task, new Map(tasks.map((entry) => [entry.id, entry])))) {
          return yield* boardError("conflict", "The task still waits on other tasks.");
        }
        return { tasks: [{ ...task, column: "done" as const, completedAt: now, updatedAt: now }] };
      }),
    );
  });

  /** The review task, once its caller may act on it and the work it checks is ready. */
  const requireOpenReview = Effect.fn("LanGroupBoard.requireOpenReview")(function* (
    tasks: ReadonlyArray<LanGroupTask>,
    caller: LanGroupBoardCaller,
    taskId: LanGroupTaskId,
  ) {
    const review = yield* requireTask(tasks, taskId);
    if (review.kind !== "review") {
      return yield* boardError("invalid", "The task is not a review.");
    }
    if (review.assignee.type !== "member" || review.assignee.memberId !== caller.memberId) {
      return yield* boardError("forbidden", "Only the reviewer can pass or return this review.");
    }
    if (review.column !== "done" && !waitsMet(review, new Map(tasks.map((t) => [t.id, t])))) {
      return yield* boardError("conflict", "The work it checks is not ready for review yet.");
    }
    return review;
  });

  const passReview = Effect.fn("LanGroupBoard.passReview")(function* (
    caller: LanGroupBoardCaller,
    taskId: LanGroupTaskId,
  ) {
    yield* commit(caller.groupId, (tasks, now) =>
      Effect.gen(function* () {
        const review = yield* requireOpenReview(tasks, caller, taskId);
        const checked = tasks.filter(
          (task) => task.id === review.id || review.reviews.includes(task.id),
        );
        // Passing again sends the passed tasks out again, in case delivering them failed.
        if (review.column === "done") return { tasks: checked };
        return {
          tasks: checked.map((task) =>
            task.column === "done"
              ? task
              : { ...task, column: "done" as const, completedAt: now, updatedAt: now },
          ),
        };
      }),
    );
  });

  const returnReview = Effect.fn("LanGroupBoard.returnReview")(function* (
    caller: LanGroupBoardCaller,
    taskId: LanGroupTaskId,
    reason: string,
  ) {
    yield* commit(caller.groupId, (tasks, now) =>
      Effect.gen(function* () {
        const review = yield* requireOpenReview(tasks, caller, taskId);
        if (review.column === "done") {
          return yield* boardError("conflict", "The review already passed.");
        }
        const returned = tasks.filter((task) => review.reviews.includes(task.id) && isAiWork(task));
        if (returned.length === 0) {
          return yield* boardError("invalid", "Only work an AI did can be sent back.");
        }
        // The next round starts from todo; the AI line offers it again with the reason.
        return {
          tasks: returned.map((task): LanGroupTask => ({
            ...task,
            column: "todo",
            round: task.round + 1,
            returnReason: reason,
            progress:
              task.progress === null
                ? null
                : { ...task.progress, round: task.round + 1, stage: "offered", updatedAt: now },
            completedAt: null,
            updatedAt: now,
          })),
        };
      }),
    );
  });

  return LanGroupBoard.of({
    snapshot: Effect.fn("LanGroupBoard.snapshot")(function* (groupId) {
      // One read transaction, so a confirmation never lands between the tasks and the drafts.
      const [tasks, drafts] = yield* storage(
        sql
          .withTransaction(Effect.all([readTasks(groupId), readDrafts(groupId)]))
          .pipe(NodeSqliteClient.readOnly),
      );
      return { tasks, drafts };
    }),

    handleCommand: Effect.fn("LanGroupBoard.handleCommand")(function* (caller, command) {
      if (command.type === "draft.confirm" || command.type === "draft.discard") {
        if (!caller.isOwner) {
          return yield* boardError("forbidden", "Only the group owner can settle a task draft.");
        }
        yield* command.type === "draft.confirm"
          ? confirmDraft(caller.groupId, command.draftId)
          : discardDraft(caller.groupId, command.draftId);
        return {};
      }
      switch (command.type) {
        case "task.complete":
          yield* completeTask(caller, command.taskId);
          break;
        case "review.pass":
          yield* passReview(caller, command.taskId);
          break;
        case "review.return":
          yield* returnReview(caller, command.taskId, command.reason);
          break;
        case "task.create":
        case "task.assignToMyAi":
        case "task.retry":
        case "task.remove":
        case "job.delegate":
          return yield* boardError("unavailable", "This group's host cannot do that yet.");
      }
      return {};
    }),

    createWorkPlan: Effect.fn("LanGroupBoard.createWorkPlan")(function* () {
      return yield* boardError("unavailable", "This group's host cannot take work plans yet.");
    }),

    createDraft: Effect.fn("LanGroupBoard.createDraft")(function* (groupId, input) {
      const title = input.title.trim();
      if (title.length === 0) return yield* boardError("invalid", "The task draft has no title.");
      const draft: LanGroupDraft = {
        id: LanGroupDraftId.make(yield* newId("draft")),
        title,
        requestedBy: input.requestedBy,
        sourceMessageId: input.sourceMessageId,
        tasks: input.tasks,
        status: "pending",
        createdAt: yield* nowIso,
      };
      const insert = encodeDraftRow({
        draft_id: draft.id,
        group_id: groupId,
        title: draft.title,
        requested_by: draft.requestedBy,
        source_message_id: draft.sourceMessageId,
        tasks: draft.tasks,
        status: draft.status,
        created_at: draft.createdAt,
      }).pipe(Effect.flatMap((row) => sql`INSERT INTO lan_group_drafts ${sql.insert(row)}`));
      yield* writes.withPermit(
        storage(insert).pipe(Effect.andThen(publish(groupId, { type: "draft.upserted", draft }))),
      );
      return draft;
    }),

    createTask: Effect.fn("LanGroupBoard.createTask")(function* (groupId, input) {
      const title = input.title.trim();
      if (title.length === 0) return yield* boardError("invalid", "The task has no title.");
      const members = yield* memberIds(groupId);
      if (input.assignee.type !== "group-ai" && !members.has(input.assignee.memberId)) {
        return yield* boardError("invalid", "The task goes to someone who is not in the group.");
      }
      const id = LanGroupTaskId.make(yield* newId("task"));
      const after = yield* commit(groupId, (_tasks, now) =>
        Effect.succeed({
          tasks: [
            {
              id,
              groupId,
              requirement: null,
              draftId: null,
              title,
              details: input.details,
              acceptanceCriteria: input.acceptanceCriteria,
              kind: "work" as const,
              assignee: input.assignee,
              waitsOn: [],
              reviews: [],
              column: "todo" as const,
              requestedBy: input.requestedBy,
              round: 0,
              returnReason: null,
              progress: null,
              sourceMessageId: input.sourceMessageId,
              createdAt: now,
              updatedAt: now,
              completedAt: null,
            },
          ],
        }),
      );
      return after.get(id) as LanGroupTask;
    }),

    getTask: Effect.fn("LanGroupBoard.getTask")(function* (groupId, taskId) {
      const rows = yield* storage(
        sql`
          SELECT * FROM lan_group_tasks WHERE group_id = ${groupId} AND task_id = ${taskId}
        `.pipe(Effect.flatMap(decodeTaskRows)),
      );
      if (rows[0] === undefined) {
        return yield* boardError("not-found", "The task is not on the group board.");
      }
      return toTask(rows[0]);
    }),

    readyAiTasks: Effect.fn("LanGroupBoard.readyAiTasks")(function* (groupId) {
      return readyAiTasks(yield* storage(readTasks(groupId)));
    }),

    applyProgress: Effect.fn("LanGroupBoard.applyProgress")(function* (groupId, taskId, progress) {
      const after = yield* commit(groupId, (tasks, now) =>
        Effect.gen(function* () {
          const task = yield* requireTask(tasks, taskId);
          if (!isAiWork(task)) {
            return yield* boardError("invalid", "Only an AI's task takes progress reports.");
          }
          // A report from a round that was sent back is about work that no longer counts.
          if (progress.round !== task.round) return { tasks: [] };
          if (task.column === "review" || task.column === "done") {
            const merged = mergeLateProgress(task.progress, progress);
            return { tasks: [{ ...task, progress: merged, updatedAt: now }] };
          }
          const column = columnForStage(progress.stage, isUnderReview(task.id, tasks));
          return {
            tasks: [
              {
                ...task,
                column,
                progress,
                completedAt: column === "done" ? now : null,
                updatedAt: now,
              },
            ],
          };
        }),
      );
      return after.get(taskId) as LanGroupTask;
    }),
  });
});

export const layerBoard = Layer.effect(LanGroupBoard, make);
