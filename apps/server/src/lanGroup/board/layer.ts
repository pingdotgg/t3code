import {
  IsoDateTime,
  LAN_GROUP_DELEGATION_MAX_DEPTH,
  LAN_GROUP_DELEGATION_MAX_TASKS,
  type LanGroupAiRef,
  type LanGroupAssignee,
  LanGroupAttachment,
  type LanGroupAttachmentId,
  type LanGroupCommand,
  LanGroupDraft,
  LanGroupDraftId,
  LanGroupError,
  type LanGroupEvent,
  type LanGroupId,
  type LanGroupJobId,
  LanGroupMemberId,
  type LanGroupMessageId,
  LanGroupRoundKind,
  LanGroupTask,
  type LanGroupTaskChange,
  LanGroupTaskId,
  LanGroupTaskOrigin,
  LanGroupTaskProgress,
  type LanGroupWorkStep,
  ModelSelection,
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
  aiKey,
  assigneeProblem,
  changeableState,
  columnForStage,
  currentStage,
  delegationPlace,
  dependentsOf,
  draftProblem,
  endedUndone,
  isAiWork,
  isArchived,
  isPersonWork,
  isUnderReview,
  mergeLateProgress,
  nextRoundProgress,
  readyAiTasks,
  settleReviews,
  waitsFor,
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
  attachments: Schema.fromJsonString(Schema.Array(LanGroupAttachment)),
  origin: Schema.NullOr(Schema.fromJsonString(LanGroupTaskOrigin)),
  ai_model: Schema.NullOr(Schema.fromJsonString(ModelSelection)),
  round_kind: LanGroupRoundKind,
  archived_at: Schema.NullOr(IsoDateTime),
  handed_on_by: Schema.NullOr(LanGroupMemberId),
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
  attachments: row.attachments,
  origin: row.origin,
  aiModel: row.ai_model,
  roundKind: row.round_kind,
  archivedAt: row.archived_at,
  handedOnBy: row.handed_on_by,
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
  attachments: task.attachments ?? [],
  origin: task.origin ?? null,
  ai_model: task.aiModel ?? null,
  round_kind: task.roundKind ?? "first",
  archived_at: task.archivedAt ?? null,
  handed_on_by: task.handedOnBy ?? null,
  created_at: task.createdAt,
  updated_at: task.updatedAt,
  completed_at: task.completedAt,
});

/** What a task made on the board, not from a draft, starts with. */
interface NewTask {
  readonly id: LanGroupTaskId;
  readonly groupId: LanGroupId;
  readonly requirement: string | null;
  readonly title: string;
  readonly details: string;
  readonly acceptanceCriteria: ReadonlyArray<string>;
  readonly assignee: LanGroupAssignee;
  readonly waitsOn: ReadonlyArray<LanGroupTaskId>;
  readonly requestedBy: LanGroupMemberId;
  readonly sourceMessageId: LanGroupMessageId | null;
  readonly attachments: ReadonlyArray<LanGroupAttachment>;
  readonly origin: LanGroupTaskOrigin | null;
}

const newTask = (fields: NewTask, now: string): LanGroupTask => ({
  ...fields,
  draftId: null,
  kind: "work",
  reviews: [],
  column: "todo",
  round: 0,
  returnReason: null,
  progress: null,
  aiModel: null,
  roundKind: "first",
  archivedAt: null,
  handedOnBy: null,
  createdAt: now,
  updatedAt: now,
  completedAt: null,
});

/** `${taskId}#${round}`, the other way round. */
const parseJobId = (jobId: LanGroupJobId) => {
  const hash = jobId.lastIndexOf("#");
  return {
    taskId: LanGroupTaskId.make(jobId.slice(0, Math.max(hash, 1))),
    round: Number(jobId.slice(hash + 1)),
  };
};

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

  // Only what the rules and edits change after a task is made.
  const updateTask = (task: LanGroupTask) =>
    encodeTaskRow(toTaskRow(task)).pipe(
      Effect.flatMap(
        (row) => sql`
          UPDATE lan_group_tasks
          SET title = ${row.title}, details = ${row.details},
            acceptance_criteria = ${row.acceptance_criteria},
            column_key = ${row.column_key}, round_no = ${row.round_no},
            return_reason = ${row.return_reason}, progress = ${row.progress},
            assignee = ${row.assignee}, ai_model = ${row.ai_model},
            round_kind = ${row.round_kind}, archived_at = ${row.archived_at},
            handed_on_by = ${row.handed_on_by}, updated_at = ${row.updated_at}, completed_at = ${row.completed_at}
          WHERE task_id = ${row.task_id}
        `,
      ),
    );

  const setRoundRequester = (taskId: LanGroupTaskId, memberId: LanGroupMemberId) =>
    sql`UPDATE lan_group_tasks SET round_requested_by = ${memberId} WHERE task_id = ${taskId}`;

  const memberIds = (groupId: LanGroupId) =>
    bus
      .listMembers(groupId)
      .pipe(Effect.map((members) => new Set<string>(members.map((member) => member.id))));

  const requireAssignable = Effect.fn("LanGroupBoard.requireAssignable")(function* (
    groupId: LanGroupId,
    assignee: LanGroupAssignee,
  ) {
    const problem = assigneeProblem(assignee, yield* bus.listMembers(groupId));
    if (problem !== null) return yield* boardError("invalid", problem);
  });

  const requireTitle = (title: string) => {
    const trimmed = title.trim();
    return trimmed.length === 0
      ? Effect.fail(boardError("invalid", "The task has no title."))
      : Effect.succeed(trimmed);
  };

  /** Files someone uploaded to the group, to hand to the task's AI. */
  const readAttachments = (groupId: LanGroupId, ids: ReadonlyArray<LanGroupAttachmentId>) =>
    Effect.forEach(ids, (id) =>
      bus.readAttachment(groupId, id).pipe(Effect.map(({ attachment }) => attachment)),
    );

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
        // The work goes with the files its asker sent with the message the draft came from.
        const source =
          draft.sourceMessageId === null
            ? null
            : yield* bus.getMessage(groupId, draft.sourceMessageId);
        const files =
          source?.author.type === "member" && source.author.memberId === draft.requestedBy
            ? (source.attachments ?? [])
            : [];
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
          attachments: entry.kind === "work" ? files : [],
          origin: null,
          aiModel: null,
          roundKind: "first",
          archivedAt: null,
          handedOnBy: null,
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
        // The reviewer asks for the next round, which the AI's rules then judge.
        for (const task of returned) yield* setRoundRequester(task.id, caller.memberId);
        // The next round starts from todo; the AI line offers it again with the reason.
        return {
          tasks: returned.map((task): LanGroupTask => ({
            ...task,
            column: "todo",
            round: task.round + 1,
            roundKind: "returned",
            returnReason: reason,
            progress: nextRoundProgress(task.progress, task.round + 1, now),
            completedAt: null,
            updatedAt: now,
          })),
        };
      }),
    );
  });

  /** A new work task, from a person on the board or from a message. */
  const addTask = Effect.fn("LanGroupBoard.addTask")(function* (
    groupId: LanGroupId,
    input: Omit<NewTask, "id" | "groupId" | "requirement" | "waitsOn"> & {
      readonly after: ReadonlyArray<LanGroupTaskId>;
    },
  ) {
    const title = yield* requireTitle(input.title);
    yield* requireAssignable(groupId, input.assignee);
    const id = LanGroupTaskId.make(yield* newId("task"));
    const after = yield* commit(groupId, (tasks, now) =>
      Effect.gen(function* () {
        const { after: waitOn, ...fields } = input;
        const waitsOn = waitsFor(waitOn, tasks);
        if (waitsOn === null) {
          return yield* boardError("invalid", "It waits on a task that is not on the board.");
        }
        const task = newTask({ ...fields, id, groupId, title, requirement: null, waitsOn }, now);
        return { tasks: [task] };
      }),
    );
    return after.get(id) as LanGroupTask;
  });

  const handToAi = Effect.fn("LanGroupBoard.handToAi")(function* (
    caller: LanGroupBoardCaller,
    taskId: LanGroupTaskId,
    assignee: LanGroupAiRef,
    aiModel: ModelSelection | null,
  ) {
    const mine = assignee.type === "member-ai" && assignee.memberId === caller.memberId;
    // Only the caller's own machine knows its models.
    if (aiModel !== null && !mine) {
      return yield* boardError("invalid", "A model can only be picked for your own AI.");
    }
    const problem = assigneeProblem(assignee, yield* bus.listMembers(caller.groupId));
    if (problem !== null) {
      return yield* boardError("invalid", mine ? "Turn on your AI for groups first." : problem);
    }
    yield* commit(caller.groupId, (tasks, now) =>
      Effect.gen(function* () {
        const task = yield* requireTask(tasks, taskId);
        if (
          !isPersonWork(task) ||
          task.assignee.type !== "member" ||
          task.assignee.memberId !== caller.memberId
        ) {
          return yield* boardError("forbidden", "Only the person a task is for can hand it on.");
        }
        if (task.column === "done") return yield* boardError("conflict", "The task is done.");
        // The person handing it over asks for the work: the AI's rules judge them.
        yield* setRoundRequester(task.id, caller.memberId);
        return {
          tasks: [
            {
              ...task,
              assignee,
              aiModel,
              roundKind: "first",
              handedOnBy: caller.memberId,
              updatedAt: now,
            },
          ],
        };
      }),
    );
  });

  const retryTask = Effect.fn("LanGroupBoard.retryTask")(function* (
    caller: LanGroupBoardCaller,
    command: Extract<LanGroupCommand, { readonly type: "task.retry" }>,
  ) {
    yield* commit(caller.groupId, (tasks, now) =>
      Effect.gen(function* () {
        const task = yield* requireTask(tasks, command.taskId);
        if (!isAiWork(task)) return yield* boardError("invalid", "Only an AI's task is retried.");
        const aiOwner = task.assignee.type === "member-ai" ? task.assignee.memberId : null;
        if (
          !caller.isOwner &&
          caller.memberId !== aiOwner &&
          caller.memberId !== task.requestedBy
        ) {
          return yield* boardError(
            "forbidden",
            "Only the AI's owner, the person who asked for the task or the group owner can retry it.",
          );
        }
        if (isArchived(task)) {
          return yield* boardError("conflict", "The task was taken off the board.");
        }
        // Two people retrying at once, or a retry after the round moved on: only one goes.
        if (task.round !== command.expectedRound || !endedUndone(task)) {
          return yield* boardError(
            "conflict",
            "This round did not fail and was not declined, or was already retried.",
          );
        }
        yield* setRoundRequester(task.id, caller.memberId);
        const round = task.round + 1;
        return {
          tasks: [
            {
              ...task,
              column: "todo" as const,
              round,
              roundKind: "retry" as const,
              progress: nextRoundProgress(task.progress, round, now),
              completedAt: null,
              updatedAt: now,
            },
          ],
        };
      }),
    );
  });

  const removeTask = Effect.fn("LanGroupBoard.removeTask")(function* (
    caller: LanGroupBoardCaller,
    taskId: LanGroupTaskId,
  ) {
    yield* commit(caller.groupId, (tasks, now) =>
      Effect.gen(function* () {
        const task = yield* requireTask(tasks, taskId);
        if (!caller.isOwner && caller.memberId !== task.requestedBy) {
          return yield* boardError(
            "forbidden",
            "Only the person who asked for the task or the group owner can remove it.",
          );
        }
        // Removing again sends the removal out again, in case delivering it failed.
        if (isArchived(task)) return { tasks: [task] };
        if (!isAiWork(task) || !endedUndone(task)) {
          return yield* boardError(
            "conflict",
            "Only a task whose AI failed or declined it can be removed.",
          );
        }
        const dependent = tasks.find(
          (other) =>
            !isArchived(other) &&
            (other.waitsOn.includes(task.id) || other.reviews.includes(task.id)),
        );
        if (dependent !== undefined) {
          return yield* boardError(
            "conflict",
            `"${dependent.title}" waits on this task, so it cannot be removed.`,
          );
        }
        return { tasks: [{ ...task, archivedAt: now, updatedAt: now }] };
      }),
    );
  });

  const changeTask = Effect.fn("LanGroupBoard.changeTask")(function* (
    caller: LanGroupBoardCaller,
    taskId: LanGroupTaskId,
    change: LanGroupTaskChange,
    job: { readonly offered: boolean; readonly accepted: boolean },
  ) {
    const fields = change.kind === "update" ? change.fields : {};
    const title = fields.title === undefined ? undefined : yield* requireTitle(fields.title);
    if (fields.assignee !== undefined) yield* requireAssignable(caller.groupId, fields.assignee);
    const after = yield* commit(caller.groupId, (tasks, now) =>
      Effect.gen(function* () {
        const task = yield* requireTask(tasks, taskId);
        // Who handed their task to an AI may take it back or hand it to another AI, nothing more.
        const handerReassigns =
          task.handedOnBy === caller.memberId &&
          fields.title === undefined &&
          fields.details === undefined &&
          fields.acceptanceCriteria === undefined &&
          fields.assignee !== undefined &&
          (fields.assignee.type !== "member" || fields.assignee.memberId === caller.memberId);
        if (!caller.isOwner && caller.memberId !== task.requestedBy && !handerReassigns) {
          return yield* boardError(
            "forbidden",
            "Only the person who asked for the task or the group owner can change or delete it.",
          );
        }
        // Deleting again sends the deletion out again, in case delivering it failed.
        if (isArchived(task) && change.kind === "delete") return { tasks: [task] };
        const state = changeableState(task, job.accepted);
        if (state === null) {
          return yield* boardError(
            "conflict",
            isArchived(task)
              ? "The task was taken off the board."
              : "The task has started or is done. Only a task that has not started, or whose AI failed, can be changed or deleted.",
          );
        }
        if (change.kind === "delete") {
          const waiting = dependentsOf(task, tasks);
          if (waiting.length > 0) {
            const titles = waiting.map((other) => `"${other.title}"`).join(", ");
            return yield* boardError(
              "conflict",
              `${titles} ${waiting.length === 1 ? "waits" : "wait"} on this task, so it cannot be deleted.`,
            );
          }
          // Work that only waited for this review to pass needs no review any more.
          const released = tasks.flatMap((other): Array<LanGroupTask> =>
            task.kind === "review" && task.reviews.includes(other.id) && other.column === "review"
              ? [{ ...other, column: "done", completedAt: now, updatedAt: now }]
              : [],
          );
          return { tasks: [{ ...task, archivedAt: now, updatedAt: now }, ...released] };
        }
        const assignee = fields.assignee ?? task.assignee;
        const reassigned = aiKey(assignee) !== aiKey(task.assignee);
        if (reassigned && state !== "not-started") {
          return yield* boardError(
            "conflict",
            "Who the task is for can only change before it starts.",
          );
        }
        if (reassigned && task.kind === "review" && assignee.type !== "member") {
          return yield* boardError("invalid", "A review has to go to a person.");
        }
        const edited: LanGroupTask = {
          ...task,
          title: title ?? task.title,
          details: fields.details ?? task.details,
          acceptanceCriteria: fields.acceptanceCriteria ?? task.acceptanceCriteria,
          assignee,
          // The old assignee's pick of model means nothing to the new one.
          aiModel: reassigned ? null : task.aiModel,
          handedOnBy:
            reassigned && (assignee.type === "member" || caller.memberId !== task.handedOnBy)
              ? null
              : task.handedOnBy,
        };
        if (
          !reassigned &&
          edited.title === task.title &&
          edited.details === task.details &&
          edited.acceptanceCriteria.length === task.acceptanceCriteria.length &&
          edited.acceptanceCriteria.every((line, index) => line === task.acceptanceCriteria[index])
        ) {
          return { tasks: [task] };
        }
        // Whoever changed what it asks for asks for it now: the AI's rules judge them, not the
        // person who first asked for something else.
        yield* setRoundRequester(task.id, caller.memberId);
        // An offer nobody took yet goes out again as the next round, with what the task says now:
        // the machine that got it keeps each job as first offered.
        const reoffer = job.offered && state === "not-started";
        const round = reoffer ? task.round + 1 : task.round;
        return {
          tasks: [
            {
              ...edited,
              round,
              progress: reoffer ? nextRoundProgress(task.progress, round, now) : task.progress,
              updatedAt: now,
            },
          ],
        };
      }),
    );
    return after.get(taskId) as LanGroupTask;
  });

  const delegate = Effect.fn("LanGroupBoard.delegate")(function* (
    caller: LanGroupBoardCaller,
    command: Extract<LanGroupCommand, { readonly type: "job.delegate" }>,
  ) {
    const title = yield* requireTitle(command.title);
    yield* requireAssignable(caller.groupId, command.assignee);
    const parentJob = parseJobId(command.parentJobId);
    let taskId = LanGroupTaskId.make(yield* newId("task"));
    // Counting the chain's tasks and adding this one happen in one transaction under the write
    // lock, so two hand-offs racing for the last place cannot both get it.
    yield* commit(caller.groupId, (tasks, now) =>
      Effect.gen(function* () {
        const made = yield* sql<{ readonly task_id: string }>`
          SELECT task_id FROM lan_group_delegations
          WHERE group_id = ${caller.groupId} AND parent_job_id = ${command.parentJobId}
            AND call_id = ${command.callId}
        `;
        if (made[0] !== undefined) {
          const task = yield* requireTask(tasks, LanGroupTaskId.make(made[0].task_id));
          taskId = task.id;
          return { tasks: [task] };
        }
        const parent = yield* requireTask(tasks, parentJob.taskId);
        const stage = currentStage(parent);
        if (
          !isAiWork(parent) ||
          isArchived(parent) ||
          parent.round !== parentJob.round ||
          (stage !== "started" && stage !== "pr-opened")
        ) {
          return yield* boardError(
            "conflict",
            "Only an AI's job that is running can hand out work.",
          );
        }
        const place = delegationPlace(parent, command.assignee, tasks, {
          maxTasks: LAN_GROUP_DELEGATION_MAX_TASKS,
          maxDepth: LAN_GROUP_DELEGATION_MAX_DEPTH,
        });
        if ("problem" in place) return yield* boardError("conflict", place.problem);
        const attachments = (command.attachmentIds ?? []).map((id) =>
          (parent.attachments ?? []).find((attachment) => attachment.id === id),
        );
        if (attachments.some((attachment) => attachment === undefined)) {
          return yield* boardError(
            "invalid",
            "Only the files of the task at hand can be passed on.",
          );
        }
        const root = tasks.find((task) => task.id === place.rootTaskId) ?? parent;
        yield* sql`
          INSERT INTO lan_group_delegations (group_id, parent_job_id, call_id, task_id)
          VALUES (${caller.groupId}, ${command.parentJobId}, ${command.callId}, ${taskId})
        `;
        const task = newTask(
          {
            id: taskId,
            groupId: caller.groupId,
            requirement: parent.requirement,
            title,
            details: command.details,
            acceptanceCriteria: command.acceptanceCriteria,
            assignee: command.assignee,
            waitsOn: command.afterParent ? (waitsFor([parent.id], tasks) ?? []) : [],
            // The person who asked for the first task stays the one who asked.
            requestedBy: root.requestedBy,
            sourceMessageId: null,
            attachments: attachments.filter((attachment) => attachment !== undefined),
            origin: {
              dispatchedBy:
                parent.assignee.type === "member-ai" ? parent.assignee : { type: "group-ai" },
              parentTaskId: parent.id,
              rootTaskId: place.rootTaskId,
              depth: place.depth,
            },
          },
          now,
        );
        return { tasks: [task] };
      }),
    );
    return taskId;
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
        case "task.create": {
          const task = yield* addTask(caller.groupId, {
            title: command.title,
            details: command.details,
            acceptanceCriteria: command.acceptanceCriteria,
            assignee: command.assignee,
            after: command.waitsOn,
            requestedBy: caller.memberId,
            sourceMessageId: null,
            attachments: yield* readAttachments(caller.groupId, command.attachmentIds ?? []),
            origin: null,
          });
          return { taskIds: [task.id] };
        }
        case "task.assignToMyAi":
          yield* handToAi(
            caller,
            command.taskId,
            { type: "member-ai", memberId: caller.memberId },
            command.aiModel,
          );
          break;
        case "task.handToAi":
          yield* handToAi(caller, command.taskId, command.ai, command.aiModel);
          break;
        case "task.retry":
          yield* retryTask(caller, command);
          break;
        case "task.remove":
          yield* removeTask(caller, command.taskId);
          break;
        case "job.delegate":
          return { taskIds: [yield* delegate(caller, command)] };
      }
      return {};
    }),

    changeTask,

    createWorkPlan: Effect.fn("LanGroupBoard.createWorkPlan")(function* (groupId, input) {
      if (input.attachments.length > 0) {
        // Only what its sender sent with the message the plan came with.
        const message = yield* bus.getMessage(groupId, input.sourceMessageId);
        const sent =
          message?.author.type === "member" && message.author.memberId === input.requestedBy
            ? (message.attachments ?? [])
            : [];
        if (input.attachments.some((file) => !sent.some((entry) => entry.id === file.id))) {
          return yield* boardError(
            "invalid",
            "A work plan only takes the files its sender sent with the message it came with.",
          );
        }
      }
      const members = yield* bus.listMembers(groupId);
      const steps: Array<LanGroupWorkStep & { readonly id: LanGroupTaskId }> = [];
      for (const step of input.plan.steps) {
        const problem = assigneeProblem(step.assignee, members);
        if (problem !== null) return yield* boardError("invalid", problem);
        steps.push({
          ...step,
          title: yield* requireTitle(step.title),
          id: LanGroupTaskId.make(yield* newId("task")),
        });
      }
      const after = yield* commit(groupId, (_tasks, now) =>
        Effect.succeed({
          // In order, each step waits on the one before; nothing reviews a step just made.
          tasks: steps.map((step, index) =>
            newTask(
              {
                id: step.id,
                groupId,
                requirement: null,
                title: step.title,
                details: step.details,
                acceptanceCriteria: [],
                assignee: step.assignee,
                waitsOn:
                  input.plan.mode === "sequential" && index > 0 ? [steps[index - 1]!.id] : [],
                requestedBy: input.requestedBy,
                sourceMessageId: input.sourceMessageId,
                attachments: input.attachments,
                origin: null,
              },
              now,
            ),
          ),
        }),
      );
      return steps.map((step) => after.get(step.id) as LanGroupTask);
    }),

    roundRequester: Effect.fn("LanGroupBoard.roundRequester")(function* (groupId, taskId) {
      const rows = yield* storage(
        sql<{ readonly round_requested_by: string | null }>`
          SELECT round_requested_by FROM lan_group_tasks
          WHERE group_id = ${groupId} AND task_id = ${taskId}
        `,
      );
      if (rows[0] === undefined) {
        return yield* boardError("not-found", "The task is not on the group board.");
      }
      const memberId = rows[0].round_requested_by;
      return memberId === null ? null : LanGroupMemberId.make(memberId);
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
      return yield* addTask(groupId, {
        title: input.title,
        details: input.details,
        acceptanceCriteria: input.acceptanceCriteria,
        assignee: input.assignee,
        after: input.waitsOn ?? [],
        requestedBy: input.requestedBy,
        sourceMessageId: input.sourceMessageId,
        attachments: input.attachments ?? [],
        origin: input.origin ?? null,
      });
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
