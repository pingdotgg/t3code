import {
  IsoDateTime,
  ModelSelection,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

export const TaskId = TrimmedNonEmptyString.pipe(Schema.brand("TaskId"));
export type TaskId = typeof TaskId.Type;

export const TaskEventId = TrimmedNonEmptyString.pipe(Schema.brand("TaskEventId"));
export type TaskEventId = typeof TaskEventId.Type;

export const TaskTag = TrimmedNonEmptyString;
export type TaskTag = typeof TaskTag.Type;

/** Opaque, lexicographically sortable position in one environment's global task order. */
export const TaskRank = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[0-9a-f]{16}$/)),
  Schema.brand("TaskRank"),
);
export type TaskRank = typeof TaskRank.Type;

/** ISO 8601 date-time with an explicit offset, for example 2026-10-02T09:00:00Z. */
export const TaskDateTime = Schema.String.pipe(
  Schema.check(
    Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/),
  ),
);
export type TaskDateTime = typeof TaskDateTime.Type;

/**
 * Who a task is for. Agents start on `agent` tasks by their triggers. A
 * `person` task is the user's own work: an agent starts on it only when the
 * task carries every one of that agent's start tags, never by status alone.
 */
export const TaskAudience = Schema.Literals(["agent", "person"]);
export type TaskAudience = typeof TaskAudience.Type;

/** A routine is a person task planned again and again; it never starts agents. */
export const TaskKind = Schema.Literals(["task", "routine"]);
export type TaskKind = typeof TaskKind.Type;

/**
 * Which built-in workflow an install follows: its standard statuses, their
 * default group order, its default instructions and whether the server marks
 * crashed runs Failed. Installs from before workflow versions stay on 1 until
 * they opt in; new installs start on the current one.
 */
export const TaskWorkflowVersion = Schema.Literals([1, 2]);
export type TaskWorkflowVersion = typeof TaskWorkflowVersion.Type;
export const LEGACY_TASK_WORKFLOW_VERSION = 1 as const satisfies TaskWorkflowVersion;
export const CURRENT_TASK_WORKFLOW_VERSION = 2 as const satisfies TaskWorkflowVersion;

/** Workflow 1's standard statuses, in workflow order. */
export const LEGACY_TASK_STATUSES = [
  "Idea",
  "Backlog",
  "To Do",
  "In Progress",
  "In Review",
  "Needs Input",
  "Needs Review",
  "Blocked",
  "Done",
  "Cancelled",
] as const;

/**
 * The statuses the UI offers and defaults to, in workflow order. Statuses are
 * free strings; these spellings keep "done" and "Done" from becoming two.
 */
export const TASK_STATUSES = [
  "Idea",
  "Queued",
  "To Do",
  "In Progress",
  "In Review",
  "Needs You",
  "Blocked",
  "Failed",
  "To Verify",
  "Done",
  "Cancelled",
] as const;
export const DEFAULT_TASK_STATUS = "To Do" as const;

export function taskStatusesFor(version: TaskWorkflowVersion): readonly string[] {
  return version === LEGACY_TASK_WORKFLOW_VERSION ? LEGACY_TASK_STATUSES : TASK_STATUSES;
}

/** Status names compare without case or spacing: "done" only respells "Done". */
export function sameTaskStatus(left: string, right: string): boolean {
  const normalize = (status: string) => status.trim().replace(/\s+/g, " ").toLowerCase();
  return normalize(left) === normalize(right);
}

/** The statuses the planner sets on person tasks: Restore and Done. */
export const PERSON_OPEN_STATUS = DEFAULT_TASK_STATUS;
export const PERSON_DONE_STATUS = "Done" as const;
/**
 * The status the planner's Restore sets on agent tasks. No agent starts on it,
 * so a restored task waits until a person moves it on.
 */
export const AGENT_RESTORED_STATUS = "Restored" as const;

/**
 * Why a person task cannot have this status, or null. A person task is open
 * or done; archive is separate, and deferring is a schedule or notBefore.
 */
export function personTaskStatusError(audience: TaskAudience, status: string): string | null {
  return audience === "person" && status !== PERSON_OPEN_STATUS && status !== PERSON_DONE_STATUS
    ? `A person task's status is "${PERSON_OPEN_STATUS}" (open) or "${PERSON_DONE_STATUS}", not "${status}". To defer it, leave it unscheduled or set notBefore.`
    : null;
}

/** The status a task keeps when it becomes a person task: Done stays done, any other reopens. */
export function statusForPersonAudience(status: string): string {
  return sameTaskStatus(status, PERSON_DONE_STATUS) ? PERSON_DONE_STATUS : PERSON_OPEN_STATUS;
}

/** Why a kind and audience cannot go together, or null. Routines are person tasks. */
export function taskKindAudienceError(kind: TaskKind, audience: TaskAudience): string | null {
  return kind === "routine" && audience !== "person"
    ? "A routine is a person task: its audience must be person."
    : null;
}

export const Task = Schema.Struct({
  id: TaskId,
  rank: TaskRank,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  description: Schema.String,
  output: Schema.NullOr(Schema.String),
  status: TrimmedNonEmptyString,
  priority: Schema.NullOr(TrimmedNonEmptyString),
  createdBy: TrimmedNonEmptyString,
  assigneeAgentRunId: Schema.NullOr(TrimmedNonEmptyString),
  sourceThreadId: Schema.NullOr(ThreadId),
  sourceRunId: Schema.NullOr(TrimmedNonEmptyString),
  /** Immutable creation lineage, computed by the server. Null for legacy/unknown origins. */
  rootThreadId: Schema.NullOr(ThreadId),
  parentTaskId: Schema.NullOr(TaskId),
  parentRunId: Schema.NullOr(TrimmedNonEmptyString),
  metadata: Schema.Unknown,
  tags: Schema.Array(TaskTag),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  /**
   * Set while the task is archived. Independent of status: archived tasks are
   * hidden by default, no agent starts on them, and their active runs end.
   * Changed only through archive and unarchive.
   */
  archivedAt: Schema.NullOr(IsoDateTime),
  /** No agent run starts on this task before this time. */
  notBefore: Schema.NullOr(IsoDateTime),
  /**
   * Last real change to title, description, status, tags, notBefore, archivedAt,
   * projectId, audience or kind, computed by the server. An agent runs again only after such a change.
   */
  triggerChangedAt: IsoDateTime,
  /** Absent from tasks RPC version 12 and older: such tasks are agent tasks. */
  audience: TaskAudience.pipe(Schema.withDecodingDefaultKey(Effect.succeed("agent" as const))),
  /** Absent from tasks RPC version 12 and older: such tasks are plain tasks. */
  kind: TaskKind.pipe(Schema.withDecodingDefaultKey(Effect.succeed("task" as const))),
});
export type Task = typeof Task.Type;

/**
 * A task, or a task list item, as RPC responses carry it. Tasks RPC version 11
 * named the archive time `closedAt` and required it, so responses also carry a
 * read-only `closedAt` equal to `archivedAt` for clients on that version, and a
 * response from a version 11 server, with only `closedAt`, decodes with it as
 * `archivedAt`. Writes never take `closedAt`: archive and unarchive change it.
 */
const withClosedAtAlias = <
  S extends Schema.Top & { readonly Encoded: { readonly archivedAt: string | null } },
>(
  schema: S,
) =>
  Schema.Unknown.pipe(
    Schema.decodeTo(
      schema,
      SchemaTransformation.transform<S["Encoded"], unknown>({
        decode: (raw) => {
          if (typeof raw !== "object" || raw === null || "archivedAt" in raw) {
            return raw as S["Encoded"];
          }
          const { closedAt, ...rest } = raw as { readonly closedAt?: unknown };
          return { ...rest, archivedAt: closedAt } as S["Encoded"];
        },
        encode: (task) => ({ ...task, closedAt: task.archivedAt }),
      }),
    ),
  );

export const TaskResponse = withClosedAtAlias(Task);

export const TaskEvent = Schema.Struct({
  id: TaskEventId,
  taskId: TaskId,
  kind: TrimmedNonEmptyString,
  payload: Schema.Unknown,
  createdAt: IsoDateTime,
});
export type TaskEvent = typeof TaskEvent.Type;

export const TaskGetInput = Schema.Struct({ id: TaskId });
export type TaskGetInput = typeof TaskGetInput.Type;

export const TaskDeleteInput = Schema.Struct({ id: TaskId });
export type TaskDeleteInput = typeof TaskDeleteInput.Type;

export const TaskCreateInput = Schema.Struct({
  id: Schema.optional(TaskId),
  /** Without a project the task goes to the Inbox project, created on first use. */
  projectId: Schema.optional(ProjectId),
  title: TrimmedNonEmptyString,
  description: Schema.String,
  output: Schema.optional(Schema.NullOr(Schema.String)),
  status: TrimmedNonEmptyString,
  priority: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  createdBy: Schema.optional(TrimmedNonEmptyString),
  assigneeAgentRunId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  sourceThreadId: Schema.optional(Schema.NullOr(ThreadId)),
  sourceRunId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  metadata: Schema.optional(Schema.Unknown),
  tags: Schema.optional(Schema.Array(TaskTag)),
  notBefore: Schema.optional(Schema.NullOr(TaskDateTime)),
  /** Defaults to agent, as before version 13. */
  audience: Schema.optional(TaskAudience),
  kind: Schema.optional(TaskKind),
  /** Places the new task next to a neighbor in the global order; without either it goes first. */
  beforeTaskId: Schema.optional(TaskId),
  afterTaskId: Schema.optional(TaskId),
});
export type TaskCreateInput = typeof TaskCreateInput.Type;

/** One task of task_create, alone or as an item of its tasks list. */
export const TaskToolCreateItem = Schema.Struct({
  id: Schema.optional(TaskId),
  title: TrimmedNonEmptyString,
  description: Schema.String,
  output: Schema.optional(Schema.NullOr(Schema.String)),
  status: TrimmedNonEmptyString,
  priority: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  createdBy: Schema.optional(TrimmedNonEmptyString),
  assigneeAgentRunId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  sourceThreadId: Schema.optional(Schema.NullOr(ThreadId)),
  sourceRunId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  metadata: Schema.optional(Schema.Unknown),
  tags: Schema.optional(Schema.Array(TaskTag)),
  notBefore: Schema.optional(Schema.NullOr(TaskDateTime)),
  /**
   * Required from agents, with no default: a missing audience used to make
   * the user's own tasks agent tasks. A routine is always a person task.
   */
  audience: TaskAudience,
  kind: Schema.optional(TaskKind),
});
export type TaskToolCreateItem = typeof TaskToolCreateItem.Type;

export const TaskToolCreateInput = Schema.Struct({
  projectId: Schema.optional(ProjectId),
  workspaceRoot: Schema.optional(TrimmedNonEmptyString),
  ...TaskToolCreateItem.fields,
});
export type TaskToolCreateInput = typeof TaskToolCreateInput.Type;

export const TASK_CREATE_BATCH_LIMIT = 50;

/**
 * task_create with a tasks list: one project for every task. Items are
 * decoded one by one, so an invalid item can be named in the error.
 */
export const TaskToolCreateBatchInput = Schema.Struct({
  projectId: Schema.optional(ProjectId),
  workspaceRoot: Schema.optional(TrimmedNonEmptyString),
  tasks: Schema.Array(Schema.Unknown),
});

/** Optional parts of task_context, left out by default to keep chats small. */
export const TaskToolContextInclude = Schema.Literals([
  "projects",
  "providers",
  "agentCreation",
  "automationCreation",
]);
export type TaskToolContextInclude = typeof TaskToolContextInclude.Type;

export const TaskToolContextInput = Schema.Struct({
  projectId: Schema.optional(ProjectId),
  workspaceRoot: Schema.optional(TrimmedNonEmptyString),
  modelSelection: Schema.optional(ModelSelection),
  modelAlias: Schema.optional(TrimmedNonEmptyString),
  include: Schema.optional(Schema.Array(TaskToolContextInclude)),
});
export type TaskToolContextInput = typeof TaskToolContextInput.Type;

export const TaskUpdateInput = Schema.Struct({
  id: TaskId,
  /** Moves the task to another project. Like status and tags, it can start agents. */
  projectId: Schema.optional(ProjectId),
  title: Schema.optional(TrimmedNonEmptyString),
  description: Schema.optional(Schema.String),
  output: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.optional(TrimmedNonEmptyString),
  priority: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  assigneeAgentRunId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  sourceThreadId: Schema.optional(Schema.NullOr(ThreadId)),
  sourceRunId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  metadata: Schema.optional(Schema.Unknown),
  tags: Schema.optional(Schema.Array(TaskTag)),
  notBefore: Schema.optional(Schema.NullOr(TaskDateTime)),
  audience: Schema.optional(TaskAudience),
  kind: Schema.optional(TaskKind),
});
export type TaskUpdateInput = typeof TaskUpdateInput.Type;

/** Which tasks a list returns: not archived (the default), archived only, or both. */
export const TaskArchiveFilter = Schema.Literals(["active", "archived", "all"]);
export type TaskArchiveFilter = typeof TaskArchiveFilter.Type;

/** Which audience a list returns. */
export const TaskAudienceFilter = Schema.Literals(["agent", "person", "all"]);
export type TaskAudienceFilter = typeof TaskAudienceFilter.Type;

/** Which kind a list returns: tasks, routines, or both. */
export const TaskKindFilter = Schema.Literals(["task", "routine", "all"]);
export type TaskKindFilter = typeof TaskKindFilter.Type;

const TaskListFilterFields = {
  projectId: Schema.optional(ProjectId),
  status: Schema.optional(TrimmedNonEmptyString),
  /** Leaves out tasks in these statuses. */
  excludeStatuses: Schema.optional(
    Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(20)),
  ),
  tags: Schema.optional(Schema.Array(TaskTag)),
  archive: Schema.optional(TaskArchiveFilter),
  /** Defaults to all. */
  audience: Schema.optional(TaskAudienceFilter),
  /** Defaults to task, so routines stay out of task lists. */
  kind: Schema.optional(TaskKindFilter),
  /** Only tasks with this creator, such as `automation:<id>` for one automation's tasks. */
  createdBy: Schema.optional(TrimmedNonEmptyString),
  /** Leaves out tasks an automation created (`createdBy` `automation:<id>`). */
  excludeAutomationTasks: Schema.optional(Schema.Boolean),
  limit: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(500))),
};
export const TaskSearchInput = Schema.Struct({
  ...TaskListFilterFields,
  /**
   * top (default): the global order from the top. bottom: from the bottom, so
   * an agent's next queued task comes first.
   */
  from: Schema.optional(Schema.Literals(["top", "bottom"])),
});
export type TaskSearchInput = typeof TaskSearchInput.Type;

// Keyset cursor for one environment and one filtered query.
export const TaskPageCursor = Schema.Struct({
  rank: TaskRank,
  id: TaskId,
});
export type TaskPageCursor = typeof TaskPageCursor.Type;
/** The `lastRun` value for tasks that never ran. */
export const TASK_LAST_RUN_NONE = "none";
/** Only tasks whose latest run (latest start) has this raw status, or `none`: never ran. */
const TaskLastRunFilter = Schema.optional(TrimmedNonEmptyString);
/** Lists that read a task's text from its own detail read leave it out of every row. */
const TaskListOmitText = Schema.optional(Schema.Boolean);

export const TaskPageInput = Schema.Struct({
  ...TaskListFilterFields,
  lastRun: TaskLastRunFilter,
  cursor: Schema.optional(TaskPageCursor),
  omitText: TaskListOmitText,
});
export type TaskPageInput = typeof TaskPageInput.Type;

/** A list's filters without its status: the counts per status a status filter chooses from. */
export const TaskStatusCountsInput = Schema.Struct({
  projectId: TaskListFilterFields.projectId,
  tags: TaskListFilterFields.tags,
  archive: TaskListFilterFields.archive,
  audience: TaskListFilterFields.audience,
  kind: TaskListFilterFields.kind,
  lastRun: TaskLastRunFilter,
});
export type TaskStatusCountsInput = typeof TaskStatusCountsInput.Type;
export const TaskStatusCount = Schema.Struct({ status: Schema.String, count: PositiveInt });
export type TaskStatusCount = typeof TaskStatusCount.Type;
/** Statuses with at least one task, by name. */
export const TaskStatusCountsResult = Schema.Struct({ counts: Schema.Array(TaskStatusCount) });
export type TaskStatusCountsResult = typeof TaskStatusCountsResult.Type;

/**
 * How the agents' task list shows, kept with the tasks so it follows the user
 * across devices. Status keys are lower-cased status names.
 */
export const TaskListSettings = Schema.Struct({
  groupByStatus: Schema.Boolean,
  /** Status keys in the user's group order; a status missing here keeps its default place. */
  statusGroupOrder: Schema.Array(Schema.String).check(Schema.isMaxLength(200)),
  /** Status key to open; a status missing here takes its default. */
  statusGroupOpen: Schema.Record(Schema.String, Schema.Boolean),
  /**
   * The install's workflow, set by the server only. A server from before
   * workflow versions leaves it out: it follows workflow 1.
   */
  workflowVersion: Schema.optional(TaskWorkflowVersion),
});
export type TaskListSettings = typeof TaskListSettings.Type;

export function taskWorkflowVersionOf(settings: {
  readonly workflowVersion?: TaskWorkflowVersion | undefined;
}): TaskWorkflowVersion {
  return settings.workflowVersion ?? LEGACY_TASK_WORKFLOW_VERSION;
}
export const DEFAULT_TASK_LIST_SETTINGS: TaskListSettings = {
  groupByStatus: true,
  statusGroupOrder: [],
  statusGroupOpen: {},
};
export const TaskListSettingsGetInput = Schema.Struct({});
export type TaskListSettingsGetInput = typeof TaskListSettingsGetInput.Type;
/** Changes the given settings. `statusGroupOpen` merges into the stored keys, so two devices can open different groups. */
export const TaskListSettingsUpdateInput = Schema.Struct({
  groupByStatus: Schema.optional(TaskListSettings.fields.groupByStatus),
  statusGroupOrder: Schema.optional(TaskListSettings.fields.statusGroupOrder),
  statusGroupOpen: Schema.optional(TaskListSettings.fields.statusGroupOpen),
});
export type TaskListSettingsUpdateInput = typeof TaskListSettingsUpdateInput.Type;
export const TaskRunCount = Schema.Struct({ status: Schema.String, count: PositiveInt });
export type TaskRunCount = typeof TaskRunCount.Type;
export const TaskListItem = withClosedAtAlias(
  Schema.Struct({
    ...Task.fields,
    /** Absent when the request set `omitText`. */
    description: Schema.optional(Task.fields.description),
    output: Schema.optional(Task.fields.output),
    runCounts: Schema.Array(TaskRunCount),
    /** Raw status of the task's latest run (latest start); null without runs. Absent from older servers. */
    latestRunStatus: Schema.optional(Schema.NullOr(Schema.String)),
    /** When the latest run started; null without runs. Absent from older servers. */
    latestRunStartedAt: Schema.optional(Schema.NullOr(Schema.String)),
    /** The latest run's agent thread; null without runs. Absent from older servers. */
    latestRunThreadId: Schema.optional(Schema.NullOr(Schema.String)),
  }),
);
export const TaskPageResult = Schema.Struct({
  tasks: Schema.Array(TaskListItem),
  nextCursor: Schema.NullOr(TaskPageCursor),
  statuses: Schema.Array(Schema.String),
});
export type TaskPageResult = typeof TaskPageResult.Type;

export const TaskListItemsInput = Schema.Struct({
  ids: Schema.Array(TaskId).check(Schema.isMaxLength(500)),
  omitText: TaskListOmitText,
});
export type TaskListItemsInput = typeof TaskListItemsInput.Type;
export const TaskListItemsResult = Schema.Struct({ tasks: Schema.Array(TaskListItem) });
export type TaskListItemsResult = typeof TaskListItemsResult.Type;

/**
 * A schedule entry whose reminder the server just sent, once per entry. It
 * travels only on the change stream: a client that is not connected then
 * does not see it.
 */
export const TaskReminder = Schema.Struct({
  entryId: TrimmedNonEmptyString,
  taskId: TaskId,
  title: Schema.String,
  /** The entry's date and start time, wall-clock in the schedule's time zone. */
  date: Schema.String,
  startTime: Schema.String,
});
export type TaskReminder = typeof TaskReminder.Type;

// Every connection starts with sync. Sequence gaps (e.g. a slow subscriber)
// also require a snapshot refresh; no unbounded event log is retained.
export const TaskChange = Schema.Struct({
  kind: Schema.Literals(["sync", "changed"]),
  sequence: Schema.Number,
  taskIds: Schema.Array(TaskId),
  listChanged: Schema.Boolean,
  runsChanged: Schema.Boolean,
  rootThreadIds: Schema.Array(ThreadId),
  /** Dates (YYYY-MM-DD) whose schedule entries changed; absent when none did. */
  scheduleDates: Schema.optional(Schema.Array(Schema.String)),
  /** Reminders due now; absent when none are. */
  reminders: Schema.optional(Schema.Array(TaskReminder)),
  /** An agent was saved or deleted, so bot lists are stale; absent when none was. */
  agentsChanged: Schema.optional(Schema.Boolean),
  /** The list settings changed; absent when they did not. */
  listSettingsChanged: Schema.optional(Schema.Boolean),
  /** The instruction updates' mode or an entry's state changed; absent when they did not. */
  instructionUpdatesChanged: Schema.optional(Schema.Boolean),
});
export type TaskChange = typeof TaskChange.Type;

export const TaskSearchResult = Schema.Struct({ tasks: Schema.Array(TaskResponse) });
export type TaskSearchResult = typeof TaskSearchResult.Type;

/**
 * Reorders one task using durable neighbors in the same authoritative task store.
 * Callers never calculate or submit raw ranks.
 */
export const TaskReorderInput = Schema.Struct({
  id: TaskId,
  beforeTaskId: Schema.optional(TaskId),
  afterTaskId: Schema.optional(TaskId),
});
export type TaskReorderInput = typeof TaskReorderInput.Type;

export const TASK_REORDER_MANY_MAX_IDS = 500;

/**
 * Moves several tasks as one block, in their current relative order, next to
 * a neighbor (or first). The neighbor may not be one of the moved tasks.
 */
export const TaskReorderManyInput = Schema.Struct({
  ids: Schema.Array(TaskId).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(TASK_REORDER_MANY_MAX_IDS),
  ),
  beforeTaskId: Schema.optional(TaskId),
  afterTaskId: Schema.optional(TaskId),
});
export type TaskReorderManyInput = typeof TaskReorderManyInput.Type;

export const TaskTagInput = Schema.Struct({
  taskId: TaskId,
  tag: TaskTag,
});
export type TaskTagInput = typeof TaskTagInput.Type;

export const TaskAppendEventInput = Schema.Struct({
  id: Schema.optional(TaskEventId),
  taskId: TaskId,
  kind: TrimmedNonEmptyString,
  payload: Schema.optional(Schema.Unknown),
});
export type TaskAppendEventInput = typeof TaskAppendEventInput.Type;

/**
 * Who made a recorded change: a person in the app, a task-agent run, a chat
 * thread (an agent outside a task-agent run), or the server itself.
 * Automations only create tasks, so they never appear here.
 */
export const TaskActor = Schema.Union([
  Schema.Struct({ type: Schema.Literal("person") }),
  Schema.Struct({ type: Schema.Literal("server") }),
  Schema.Struct({ type: Schema.Literal("agent-run"), agentRunId: TrimmedNonEmptyString }),
  Schema.Struct({ type: Schema.Literal("thread"), threadId: ThreadId }),
]);
export type TaskActor = typeof TaskActor.Type;

/**
 * Server-recorded history kinds in `task_events`. The event's createdAt is the
 * time of the change. Payloads stay compact: never a snapshot of the task.
 */
export const TASK_STATUS_CHANGED_EVENT = "task.status-changed" as const;
export const TASK_ARCHIVED_EVENT = "task.archived" as const;
export const TASK_UNARCHIVED_EVENT = "task.unarchived" as const;
export const TASK_VERIFICATION_RECORDED_EVENT = "task.verification-recorded" as const;
export const TASK_AGENT_NOT_STARTED_EVENT = "task.agent-not-started" as const;
export const TASK_NO_MATCHING_AGENT_EVENT = "task.no-matching-agent" as const;
export const TASK_HISTORY_EVENT_KINDS = [
  TASK_STATUS_CHANGED_EVENT,
  TASK_ARCHIVED_EVENT,
  TASK_UNARCHIVED_EVENT,
  TASK_VERIFICATION_RECORDED_EVENT,
  TASK_AGENT_NOT_STARTED_EVENT,
  TASK_NO_MATCHING_AGENT_EVENT,
] as const;

export const TaskStatusChangedPayload = Schema.Struct({
  from: Schema.String,
  to: Schema.String,
  actor: TaskActor,
});
export type TaskStatusChangedPayload = typeof TaskStatusChangedPayload.Type;

export const TaskArchiveChangedPayload = Schema.Struct({
  actor: TaskActor,
  reason: Schema.optional(Schema.String),
});
export type TaskArchiveChangedPayload = typeof TaskArchiveChangedPayload.Type;

export const TASK_ARCHIVE_MAX_IDS = 500;

/** Archive or unarchive up to 500 tasks. Neither changes a task's status. */
export const TaskArchiveInput = Schema.Struct({
  ids: Schema.Array(TaskId).check(Schema.isMinLength(1), Schema.isMaxLength(TASK_ARCHIVE_MAX_IDS)),
  reason: Schema.optional(TrimmedNonEmptyString),
});
export type TaskArchiveInput = typeof TaskArchiveInput.Type;
/**
 * `refused`: an agent asked to unarchive a task that would start an agent it
 * may not start (see `reason`). The task stays archived.
 */
export const TaskArchiveOutcome = Schema.Literals([
  "archived",
  "already-archived",
  "unarchived",
  "not-archived",
  "not-found",
  "refused",
]);
export type TaskArchiveOutcome = typeof TaskArchiveOutcome.Type;
export const TaskArchiveResult = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({
      id: TaskId,
      outcome: TaskArchiveOutcome,
      reason: Schema.optional(Schema.String),
    }),
  ),
});
export type TaskArchiveResult = typeof TaskArchiveResult.Type;

/** A task's events, newest first, optionally limited to some kinds. */
export const TaskEventsInput = Schema.Struct({
  taskId: TaskId,
  kinds: Schema.optional(Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(20))),
  limit: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(200))),
  beforeEventId: Schema.optional(TaskEventId),
});
export type TaskEventsInput = typeof TaskEventsInput.Type;
export const TaskEventsResult = Schema.Struct({ events: Schema.Array(TaskEvent) });
export type TaskEventsResult = typeof TaskEventsResult.Type;

export class TaskError extends Schema.TaggedError<TaskError>()("TaskError", {
  message: TrimmedNonEmptyString,
  /** Lets a client pick a title and an action; `message` stays what the person reads. */
  code: Schema.optional(TrimmedNonEmptyString),
  cause: Schema.optional(Schema.Defect()),
}) {}

export const TaskThreadRunCountsInput = Schema.Struct({
  threadIds: Schema.Array(ThreadId).check(Schema.isMaxLength(500)),
});
export type TaskThreadRunCountsInput = typeof TaskThreadRunCountsInput.Type;
/**
 * A thread row's counts work like notifications: active runs (running, finalizing, and a
 * blocked run awaiting input) always count; finished runs count only while unseen, that is
 * finished after the thread was last marked seen. Task lists keep their lifetime counts.
 */
export const TaskThreadRunCountsResult = Schema.Struct({
  threads: Schema.Array(
    Schema.Struct({ threadId: ThreadId, runCounts: Schema.Array(TaskRunCount) }),
  ),
});
export type TaskThreadRunCountsResult = typeof TaskThreadRunCountsResult.Type;

/** Marks the threads' finished runs as seen, for every client of the environment. */
export const TaskThreadsSeenInput = Schema.Struct({
  threadIds: Schema.Array(ThreadId).check(Schema.isMaxLength(500)),
});
export type TaskThreadsSeenInput = typeof TaskThreadsSeenInput.Type;
export const TaskThreadsSeenResult = Schema.Struct({});
export type TaskThreadsSeenResult = typeof TaskThreadsSeenResult.Type;

/** Run counts of every task in the environment, by the same rules as a thread's counts. */
export const TaskRunCountsInput = Schema.Struct({});
export type TaskRunCountsInput = typeof TaskRunCountsInput.Type;
export const TaskRunCountsResult = Schema.Struct({ runCounts: Schema.Array(TaskRunCount) });
export type TaskRunCountsResult = typeof TaskRunCountsResult.Type;

/** Tasks whose chain started in one thread that are not archived, in global order. */
export const TaskThreadTasksInput = Schema.Struct({
  threadId: ThreadId,
  limit: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(50))),
});
export type TaskThreadTasksInput = typeof TaskThreadTasksInput.Type;
export const TaskThreadTasksResult = Schema.Struct({ tasks: Schema.Array(TaskListItem) });
export type TaskThreadTasksResult = typeof TaskThreadTasksResult.Type;
