import {
  Task,
  TaskAgent,
  TaskAgentDeleteInput,
  TaskAgentId,
  TaskAgentRun,
  TaskAgentRunId,
  TaskAgentRunSearchInput,
  TaskAgentSearchInput,
  TaskActor,
  TaskAudience,
  TaskKind,
  TaskArchiveOutcome,
  TaskAutomation,
  TaskAutomationId,
  TaskAutomationReorderInput,
  TaskAutomationRun,
  TaskAutomationRunSearchInput,
  TaskAutomationSearchInput,
  TaskDeleteInput,
  TaskEvent,
  TaskEventsInput,
  TaskEventsResult,
  TaskId,
  TaskReorderInput,
  TaskReorderManyInput,
  TaskScheduleEntry,
  TaskScheduleEntryId,
  TaskScheduleForTaskInput,
  TaskScheduleForTaskResult,
  TaskScheduleProgressInput,
  TaskScheduleProgressResult,
  TaskScheduleRangeInput,
  TaskScheduleRangeResult,
  TaskScheduleSettings,
  TaskScheduleSettingsUpdateInput,
  TaskReminder,
  TaskSearchInput,
  TaskPageInput,
  TaskPageResult,
  TaskListSettings,
  TaskWorkflowVersion,
  TaskListSettingsUpdateInput,
  TaskStatusCountsInput,
  TaskStatusCountsResult,
  TaskListItemsInput,
  TaskListItemsResult,
  TaskChange,
  TaskRunCountsResult,
  TaskThreadRunCountsInput,
  TaskThreadRunCountsResult,
  TaskThreadsSeenInput,
  TaskThreadTasksInput,
  TaskThreadTasksResult,
  TaskTag,
  TaskTagInput,
  TaskUpdateInput,
} from "@t3tools/tasks-contracts/v1";
import {
  IsoDateTime,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import type * as Stream from "effect/Stream";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { TaskRepositoryError } from "./Errors.ts";

export const PersistTaskInput = Schema.Struct({
  ...Task.fields,
  rank: Schema.optional(Task.fields.rank),
  rootThreadId: Schema.optional(Task.fields.rootThreadId),
  parentTaskId: Schema.optional(Task.fields.parentTaskId),
  parentRunId: Schema.optional(Task.fields.parentRunId),
  notBefore: Schema.optional(Task.fields.notBefore),
  /** Kept on existing tasks when absent; new tasks default to agent and task. */
  audience: Schema.optional(TaskAudience),
  kind: Schema.optional(TaskKind),
  /** Kept on existing tasks: only setArchived changes it. */
  archivedAt: Schema.optional(Task.fields.archivedAt),
  /** Server-computed on every write; any supplied value is ignored. */
  triggerChangedAt: Schema.optional(Task.fields.triggerChangedAt),
  /** Trusted invocation context; never exposed as a tool argument. */
  originThreadId: Schema.optional(Schema.NullOr(ThreadId)),
  /** Recorded on a status change. Only internal callers, such as automations, leave it out: the server. */
  actor: Schema.optional(TaskActor),
});
export type PersistTaskInput = typeof PersistTaskInput.Type;

/** A task update from a trusted caller, who is recorded on a status change. */
export type UpdateTaskInput = TaskUpdateInput & { readonly actor: TaskActor };

export interface SetTasksArchivedInput {
  readonly ids: ReadonlyArray<TaskId>;
  readonly archived: boolean;
  readonly reason?: string | undefined;
  readonly actor: TaskActor;
}

/**
 * Renames one status on the tasks that have it: all of them, or only those
 * in the project, with all the tags, or among the ids. A rename relabels what
 * a status means, so it keeps triggerChangedAt and starts no agent.
 */
export interface RenameTaskStatusInput {
  readonly from: string;
  readonly to: string;
  readonly ids?: ReadonlyArray<TaskId> | undefined;
  readonly projectId?: ProjectId | undefined;
  readonly tags?: ReadonlyArray<string> | undefined;
  /** Also rename it in automations' task templates (in the project, when one is given). */
  readonly automationTemplates?: boolean | undefined;
  readonly actor: TaskActor;
  readonly dryRun?: boolean | undefined;
}

export interface RenameTaskStatusResult {
  readonly renamed: ReadonlyArray<TaskId>;
  /** Person tasks only take To Do and Done. */
  readonly skipped: ReadonlyArray<{ readonly id: TaskId; readonly reason: string }>;
  readonly automations: ReadonlyArray<string>;
}

/** Per requested id, in request order; `task` is set when this call changed it. */
export type SetTasksArchivedResult = ReadonlyArray<{
  readonly id: TaskId;
  readonly outcome: TaskArchiveOutcome;
  readonly task: Task | null;
}>;

export const PersistTaskEventInput = TaskEvent;
export type PersistTaskEventInput = typeof PersistTaskEventInput.Type;

export const PersistTaskAgentInput = TaskAgent;
export type PersistTaskAgentInput = typeof PersistTaskAgentInput.Type;

export const PersistTaskAgentRunInput = TaskAgentRun;
export type PersistTaskAgentRunInput = typeof PersistTaskAgentRunInput.Type;

export const ReplaceTaskTagsInput = Schema.Struct({
  taskId: TaskId,
  tags: Schema.Array(TaskTag),
});
export type ReplaceTaskTagsInput = typeof ReplaceTaskTagsInput.Type;

export const GetTaskInput = Schema.Struct({ id: TaskId });
export type GetTaskInput = typeof GetTaskInput.Type;

export const TouchTaskInput = Schema.Struct({
  taskId: TaskId,
  updatedAt: IsoDateTime,
});
export type TouchTaskInput = typeof TouchTaskInput.Type;

export const GetTaskAgentInput = Schema.Struct({ id: TaskAgentId });
export type GetTaskAgentInput = typeof GetTaskAgentInput.Type;

export const FindActiveTaskAgentRunInput = Schema.Struct({
  taskId: TaskId,
  agentId: TaskAgentId,
});
export type FindActiveTaskAgentRunInput = typeof FindActiveTaskAgentRunInput.Type;

export const FindActiveTaskAgentRunByThreadInput = Schema.Struct({ threadId: ThreadId });
export type FindActiveTaskAgentRunByThreadInput = typeof FindActiveTaskAgentRunByThreadInput.Type;

export const ClaimTaskAgentRunFinalizationInput = Schema.Struct({
  id: TaskAgentRunId,
  finalizingStatus: TrimmedNonEmptyString,
});
export type ClaimTaskAgentRunFinalizationInput = typeof ClaimTaskAgentRunFinalizationInput.Type;

export interface FindRunStatusTriggerInput {
  readonly taskId: TaskId;
  readonly agentId: TaskAgentId;
  readonly statuses: ReadonlyArray<string>;
  /** Only runs completed after this time qualify (the waiting agent's creation). */
  readonly completedAfter: IsoDateTime;
}

export interface FinalizeTaskAgentRunInput {
  readonly id: TaskAgentRunId;
  readonly finalizingStatus: string;
  readonly status: TaskAgentRun["status"];
  readonly completedAt: IsoDateTime;
  readonly taskId: TaskId;
  readonly taskStatus?: Task["status"];
  /**
   * Set only while this run still holds an agent task, and without moving
   * triggerChangedAt: the server reports how the run ended, it does not hand
   * the task on. Ignored when `taskStatus` is set.
   */
  readonly heldTaskStatus?: Task["status"];
  readonly taskOutput?: string | null;
  readonly releaseAssignment: boolean;
  readonly events: ReadonlyArray<PersistTaskEventInput>;
}

export const PersistTaskAutomationInput = TaskAutomation;
export type PersistTaskAutomationInput = typeof PersistTaskAutomationInput.Type;

export const PersistTaskAutomationRunInput = TaskAutomationRun;
export type PersistTaskAutomationRunInput = typeof PersistTaskAutomationRunInput.Type;

export const GetTaskAutomationInput = Schema.Struct({ id: TaskAutomationId });
export type GetTaskAutomationInput = typeof GetTaskAutomationInput.Type;

export const CountTaskAutomationDraftsInput = Schema.Struct({ projectId: ProjectId });
export type CountTaskAutomationDraftsInput = typeof CountTaskAutomationDraftsInput.Type;

/**
 * Scheduler-owned columns only.
 *
 * The scheduler works from a snapshot read at the start of a pass, so writing
 * the whole row back would revert anything a person changed in between — a
 * pause would silently resurrect itself. The `status = 'enabled'` guard and
 * this narrow column set keep a pass from touching anything it does not own.
 *
 * `firedAt`/`firedSlot`/`firedTaskId` are `null` when the pass did not create a
 * task, which leaves the stored values untouched rather than clearing them.
 */
export const UpdateTaskAutomationScheduleInput = Schema.Struct({
  id: TaskAutomationId,
  nextRunAt: Schema.NullOr(IsoDateTime),
  firedAt: Schema.NullOr(IsoDateTime),
  firedSlot: Schema.NullOr(IsoDateTime),
  firedTaskId: Schema.NullOr(TaskId),
  lastError: Schema.NullOr(Schema.String),
  failureCount: Schema.Number,
  updatedAt: IsoDateTime,
});
export type UpdateTaskAutomationScheduleInput = typeof UpdateTaskAutomationScheduleInput.Type;

/** Explicit lifecycle change for an automation the scheduler cannot keep running. */
export const ParkTaskAutomationInput = Schema.Struct({
  id: TaskAutomationId,
  status: TaskAutomation.fields.status,
  lastError: Schema.NullOr(Schema.String),
  failureCount: Schema.Number,
  updatedAt: IsoDateTime,
});
export type ParkTaskAutomationInput = typeof ParkTaskAutomationInput.Type;

export const CompleteTaskAutomationRunInput = Schema.Struct({
  automationId: TaskAutomationId,
  slot: IsoDateTime,
  taskId: Schema.NullOr(TaskId),
  outcome: TaskAutomationRun.fields.outcome,
  detail: Schema.NullOr(Schema.String),
});
export type CompleteTaskAutomationRunInput = typeof CompleteTaskAutomationRunInput.Type;

export interface TaskRepositoryShape {
  /** Use for multi-service SQL transactions containing task mutations. Events are emitted only after the outer commit. */
  readonly withChangeTransaction: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | TaskRepositoryError, R>;
  readonly upsert: (task: PersistTaskInput) => Effect.Effect<Task, TaskRepositoryError>;
  readonly getById: (
    input: GetTaskInput,
  ) => Effect.Effect<Option.Option<Task>, TaskRepositoryError>;
  readonly search: (
    input: TaskSearchInput,
  ) => Effect.Effect<ReadonlyArray<Task>, TaskRepositoryError>;
  readonly page: (input: TaskPageInput) => Effect.Effect<TaskPageResult, TaskRepositoryError>;
  /** Tasks per status for a list's filters, without its status. */
  readonly statusCounts: (
    input: TaskStatusCountsInput,
  ) => Effect.Effect<TaskStatusCountsResult, TaskRepositoryError>;
  readonly listSettings: () => Effect.Effect<TaskListSettings, TaskRepositoryError>;
  /** Saves the given list settings and announces them on the change stream. */
  readonly updateListSettings: (
    input: TaskListSettingsUpdateInput,
  ) => Effect.Effect<TaskListSettings, TaskRepositoryError>;
  /** The install's workflow (see TaskWorkflowVersion); list settings carry it to clients. */
  readonly workflowVersion: () => Effect.Effect<TaskWorkflowVersion, TaskRepositoryError>;
  /**
   * Moves the install to a workflow and announces it like a list settings
   * change. It changes no task, status or instruction text: the workflow
   * update applies those itself.
   */
  readonly setWorkflowVersion: (input: {
    readonly version: TaskWorkflowVersion;
  }) => Effect.Effect<void, TaskRepositoryError>;
  readonly items: (
    input: TaskListItemsInput,
  ) => Effect.Effect<TaskListItemsResult, TaskRepositoryError>;
  readonly changes: Stream.Stream<TaskChange>;
  readonly runCounts: () => Effect.Effect<TaskRunCountsResult, TaskRepositoryError>;
  readonly threadRunCounts: (
    input: TaskThreadRunCountsInput,
  ) => Effect.Effect<TaskThreadRunCountsResult, TaskRepositoryError>;
  /** Moves the threads' seen watermark to `seenAt`; it never moves back. */
  readonly markThreadsSeen: (
    input: TaskThreadsSeenInput & { readonly seenAt: string },
  ) => Effect.Effect<void, TaskRepositoryError>;
  readonly threadTasks: (
    input: TaskThreadTasksInput,
  ) => Effect.Effect<TaskThreadTasksResult, TaskRepositoryError>;
  readonly listAllTasks: () => Effect.Effect<ReadonlyArray<Task>, TaskRepositoryError>;
  /**
   * Tasks an agent might start on, in global order: unarchived plain tasks
   * that are for agents, or for a person and carry at least one tag.
   */
  readonly listTriggerCandidates: () => Effect.Effect<ReadonlyArray<Task>, TaskRepositoryError>;
  /** Unarchived tasks whose notBefore falls in (after, until]. */
  readonly listTasksReachingNotBefore: (input: {
    readonly after: IsoDateTime;
    readonly until: IsoDateTime;
  }) => Effect.Effect<ReadonlyArray<Task>, TaskRepositoryError>;
  readonly update: (input: UpdateTaskInput) => Effect.Effect<Task, TaskRepositoryError>;
  /**
   * Archives or unarchives tasks in one transaction and records one event per
   * changed task. Never changes a status.
   */
  readonly setArchived: (
    input: SetTasksArchivedInput,
  ) => Effect.Effect<SetTasksArchivedResult, TaskRepositoryError>;
  readonly renameTaskStatus: (
    input: RenameTaskStatusInput,
  ) => Effect.Effect<RenameTaskStatusResult, TaskRepositoryError>;
  /** Tells clients the instruction updates' mode or states changed. */
  readonly announceInstructionUpdatesChanged: () => Effect.Effect<void>;
  readonly reorder: (input: TaskReorderInput) => Effect.Effect<Task, TaskRepositoryError>;
  /** Moves the tasks as one block in their current relative order; returns them in that order. */
  readonly reorderMany: (
    input: TaskReorderManyInput,
  ) => Effect.Effect<ReadonlyArray<Task>, TaskRepositoryError>;
  /** Deletes the task with its tags and schedule entries; its events are kept. */
  readonly deleteTask: (input: TaskDeleteInput) => Effect.Effect<void, TaskRepositoryError>;
  readonly replaceTags: (input: ReplaceTaskTagsInput) => Effect.Effect<Task, TaskRepositoryError>;
  readonly addTag: (
    input: TaskTagInput & { readonly updatedAt: IsoDateTime },
  ) => Effect.Effect<Task, TaskRepositoryError>;
  readonly removeTag: (
    input: TaskTagInput & { readonly updatedAt: IsoDateTime },
  ) => Effect.Effect<Task, TaskRepositoryError>;
  /** Entries by id or on dates, ordered by date and position. */
  readonly scheduleEntries: (
    filter:
      | { readonly ids: ReadonlyArray<TaskScheduleEntryId> }
      | { readonly dates: ReadonlyArray<string> },
  ) => Effect.Effect<ReadonlyArray<TaskScheduleEntry>, TaskRepositoryError>;
  readonly scheduleRange: (
    input: TaskScheduleRangeInput,
  ) => Effect.Effect<TaskScheduleRangeResult, TaskRepositoryError>;
  readonly scheduleForTask: (
    input: TaskScheduleForTaskInput,
  ) => Effect.Effect<TaskScheduleForTaskResult, TaskRepositoryError>;
  /** One row per requested task, zero counts included. */
  readonly scheduleProgress: (
    input: TaskScheduleProgressInput,
  ) => Effect.Effect<TaskScheduleProgressResult, TaskRepositoryError>;
  /**
   * Inserts or replaces whole entries in one transaction and publishes one
   * change naming every date they left or entered and their tasks. Callers
   * compute positions; positions only need to be unique once all are written.
   */
  readonly putScheduleEntries: (
    entries: ReadonlyArray<TaskScheduleEntry>,
  ) => Effect.Effect<ReadonlyArray<TaskScheduleEntry>, TaskRepositoryError>;
  /** Deletes entries and returns them as they were; unknown ids are ignored. */
  readonly deleteScheduleEntries: (
    ids: ReadonlyArray<TaskScheduleEntryId>,
  ) => Effect.Effect<ReadonlyArray<TaskScheduleEntry>, TaskRepositoryError>;
  readonly scheduleSettings: () => Effect.Effect<TaskScheduleSettings, TaskRepositoryError>;
  /** Changes the settings and recomputes every pending reminder, in one transaction. */
  readonly updateScheduleSettings: (
    input: TaskScheduleSettingsUpdateInput,
  ) => Effect.Effect<TaskScheduleSettings, TaskRepositoryError>;
  /**
   * Recomputes pending reminders with the current settings and time, e.g. at
   * startup after the server's zone changed. Reminders already sent at an
   * unchanged instant stay sent.
   */
  readonly recomputeReminders: () => Effect.Effect<void, TaskRepositoryError>;
  /**
   * Claims up to `limit` due reminders, each once (the claim is stored, so a
   * restart never repeats it), and publishes the ones still worth sending on
   * the change stream: open entries of live tasks that have not started.
   */
  readonly claimDueReminders: (input: {
    readonly limit: number;
  }) => Effect.Effect<ReadonlyArray<TaskReminder>, TaskRepositoryError>;
  readonly appendEvent: (
    input: PersistTaskEventInput,
  ) => Effect.Effect<TaskEvent, TaskRepositoryError>;
  readonly events: (input: TaskEventsInput) => Effect.Effect<TaskEventsResult, TaskRepositoryError>;
  readonly upsertAgent: (
    input: PersistTaskAgentInput,
  ) => Effect.Effect<TaskAgent, TaskRepositoryError>;
  readonly getAgentById: (
    input: GetTaskAgentInput,
  ) => Effect.Effect<Option.Option<TaskAgent>, TaskRepositoryError>;
  readonly searchAgents: (
    input: TaskAgentSearchInput,
  ) => Effect.Effect<ReadonlyArray<TaskAgent>, TaskRepositoryError>;
  readonly listAllAgents: () => Effect.Effect<ReadonlyArray<TaskAgent>, TaskRepositoryError>;
  readonly deleteAgent: (input: TaskAgentDeleteInput) => Effect.Effect<void, TaskRepositoryError>;
  readonly createAgentRun: (
    input: PersistTaskAgentRunInput,
  ) => Effect.Effect<TaskAgentRun, TaskRepositoryError>;
  /**
   * Creates a run only if, at insert time, its task is not archived and its agent exists
   * and is enabled, and, unless `startableAt` is null, the task is past its
   * notBefore at that time and passes the audience and kind rules of
   * `startsForTask`. None when an archive, postponement, audience or kind
   * change, disable or delete won the race. Explicit continuations pass null:
   * they ignore notBefore, audience and kind, as they ignore triggers.
   */
  readonly startAgentRun: (
    input: PersistTaskAgentRunInput & {
      readonly startableAt: string | null;
      /**
       * When the run starts on an agent task in status `from`, the task moves
       * to `to` without moving triggerChangedAt.
       */
      readonly reopenTaskStatus?: { readonly from: string; readonly to: string };
    },
  ) => Effect.Effect<Option.Option<TaskAgentRun>, TaskRepositoryError>;
  readonly getAgentRunById: (input: {
    readonly id: TaskAgentRunId;
  }) => Effect.Effect<Option.Option<TaskAgentRun>, TaskRepositoryError>;
  readonly findActiveAgentRunForTaskAgent: (
    input: FindActiveTaskAgentRunInput,
  ) => Effect.Effect<Option.Option<TaskAgentRun>, TaskRepositoryError>;
  readonly findActiveAgentRunByThreadId: (
    input: FindActiveTaskAgentRunByThreadInput,
  ) => Effect.Effect<Option.Option<TaskAgentRun>, TaskRepositoryError>;
  readonly findLatestAgentRunByThreadId: (
    input: FindActiveTaskAgentRunByThreadInput,
  ) => Effect.Effect<Option.Option<TaskAgentRun>, TaskRepositoryError>;
  readonly listActiveAgentRunsForTask: (
    input: GetTaskInput,
  ) => Effect.Effect<ReadonlyArray<TaskAgentRun>, TaskRepositoryError>;
  readonly listAllActiveAgentRuns: () => Effect.Effect<
    ReadonlyArray<TaskAgentRun>,
    TaskRepositoryError
  >;
  readonly claimAgentRunFinalization: (
    input: ClaimTaskAgentRunFinalizationInput,
  ) => Effect.Effect<boolean, TaskRepositoryError>;
  readonly finalizeAgentRun: (
    input: FinalizeTaskAgentRunInput,
  ) => Effect.Effect<boolean, TaskRepositoryError>;
  readonly searchAgentRuns: (
    input: TaskAgentRunSearchInput,
  ) => Effect.Effect<ReadonlyArray<TaskAgentRun>, TaskRepositoryError>;
  /**
   * Runs of other agents on the task, latest completed first, that ended in one
   * of the statuses, are their agent's latest run on the task, were not
   * themselves started by a run status, and have no run of `agentId` started
   * after them.
   */
  readonly findRunStatusTriggers: (
    input: FindRunStatusTriggerInput,
  ) => Effect.Effect<ReadonlyArray<TaskAgentRun>, TaskRepositoryError>;
  readonly upsertAutomation: (
    input: PersistTaskAutomationInput,
  ) => Effect.Effect<TaskAutomation, TaskRepositoryError>;
  /** Plain insert; fails when the id already exists. Used by the tool path. */
  readonly insertAutomation: (
    input: PersistTaskAutomationInput,
  ) => Effect.Effect<TaskAutomation, TaskRepositoryError>;
  /**
   * Resolves `false` when the automation is no longer enabled, meaning a person
   * paused or deleted it while the scheduler pass was in flight.
   */
  readonly updateAutomationSchedule: (
    input: UpdateTaskAutomationScheduleInput,
  ) => Effect.Effect<boolean, TaskRepositoryError>;
  readonly parkAutomation: (
    input: ParkTaskAutomationInput,
  ) => Effect.Effect<boolean, TaskRepositoryError>;
  /** Unarchived tasks this automation produced, matched on durable task metadata. */
  readonly countOpenAutomationTasks: (
    input: GetTaskAutomationInput,
  ) => Effect.Effect<number, TaskRepositoryError>;
  readonly getAutomationById: (
    input: GetTaskAutomationInput,
  ) => Effect.Effect<Option.Option<TaskAutomation>, TaskRepositoryError>;
  /** Moves an automation in the person's order; without a neighbor it goes first. */
  readonly reorderAutomation: (
    input: TaskAutomationReorderInput,
  ) => Effect.Effect<TaskAutomation, TaskRepositoryError>;
  /** How many tasks each automation created that still exist (`createdBy`). */
  readonly countAutomationTasks: (input: {
    readonly ids: ReadonlyArray<TaskAutomationId>;
  }) => Effect.Effect<ReadonlyMap<TaskAutomationId, number>, TaskRepositoryError>;
  readonly searchAutomations: (
    input: TaskAutomationSearchInput,
  ) => Effect.Effect<ReadonlyArray<TaskAutomation>, TaskRepositoryError>;
  readonly listAutomationsByStatus: (input: {
    readonly status: TaskAutomation["status"];
  }) => Effect.Effect<ReadonlyArray<TaskAutomation>, TaskRepositoryError>;
  readonly countAutomationDrafts: (
    input: CountTaskAutomationDraftsInput,
  ) => Effect.Effect<number, TaskRepositoryError>;
  readonly deleteAutomation: (
    input: GetTaskAutomationInput,
  ) => Effect.Effect<void, TaskRepositoryError>;
  /**
   * Claims one schedule slot. Resolves `false` when the slot was already
   * claimed, which is what makes a restarted or overlapping fire a no-op.
   */
  readonly claimAutomationSlot: (
    input: PersistTaskAutomationRunInput,
  ) => Effect.Effect<boolean, TaskRepositoryError>;
  readonly completeAutomationRun: (
    input: CompleteTaskAutomationRunInput,
  ) => Effect.Effect<void, TaskRepositoryError>;
  readonly searchAutomationRuns: (
    input: TaskAutomationRunSearchInput,
  ) => Effect.Effect<ReadonlyArray<TaskAutomationRun>, TaskRepositoryError>;
}

export class TaskRepository extends Context.Service<TaskRepository, TaskRepositoryShape>()(
  "@t3tools/tasks-server/persistence/TaskRepository",
) {}
