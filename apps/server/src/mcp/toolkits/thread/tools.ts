import {
  AgentSessionImportInput,
  CheckpointId,
  CheckpointScopeId,
  GitRefName,
  OrchestratorMcpEnvironmentTarget,
  ScheduledTaskId,
  ScheduledTask,
  OrchestrationSearchThreadsInput,
  OrchestrationThreadSearchMatch,
  OrchestrationV2ThreadForkSourcePoint,
  OrchestrationV2ContextTransfer,
  ReviewDiffChangeType,
  ReviewDiffPreviewSourceKind,
  ThreadTag,
  ThreadWorkspaceDestination,
  TrimmedNonEmptyString,
  ModelSelection,
  RuntimeMode,
  ProviderInteractionMode,
  RuntimeRequestId,
  ProviderUserInputAnswers,
  IsoDateTime,
  OrchestratorMcpFailure,
  OrchestratorMcpModelSelection,
  OrchestrationV2DispatchCommandResult,
  ThreadGroup,
  ThreadId,
  RunId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  TurnItemId,
  clampedPositiveInt,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const ThreadOrganizeTool = Tool.make("mn_thread_organize", {
  description:
    "Pin, snooze, settle, auto-settle, tag, archive, or mark a thread unread. Omit `threadId` for this thread, `snoozedUntil` to never wake. Settling this thread applies at turn end.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    action: Schema.Literals([
      "pin",
      "unpin",
      "snooze",
      "unsnooze",
      "settle",
      "unsettle",
      "auto_settle_on",
      "auto_settle_off",
      "tag",
      "untag",
      "archive",
      "unarchive",
      "mark_unread",
    ]),
    snoozedUntil: Schema.optional(IsoDateTime),
    tag: Schema.optional(ThreadTag),
  }),
  success: Schema.Union([
    OrchestrationV2DispatchCommandResult,
    Schema.Struct({ settlesWhenTurnEnds: Schema.Literal(true) }),
  ]),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    SecureRandom.SecureRandom,
  ],
})
  .annotate(Tool.Title, "Organize a thread")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Destructive, true);

const commandTool = {
  success: OrchestrationV2DispatchCommandResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    SecureRandom.SecureRandom,
  ],
};
// Its own tool, so a machine with Labs → Thread groups off advertises nothing about groups.
const ThreadGroupTool = Tool.make("mn_thread_group", {
  ...commandTool,
  description:
    'Put a thread in a group, or take it out. Omit `threadId` for this thread. `group` needs `group` {id, name, icon?}: threads that share an id form one group across projects and machines. Reuse a group by passing its id, name and icon exactly as `mn_thread_list` shows them, or use a new UUID and a short topic name. For a new group, set `icon` {kind: "lucide", name, color}: the Lucide name that best fits the work (any name on lucide.dev, such as credit-card, flask-conical or rocket) and a color other groups do not use. Changing a group\'s name or icon updates one thread: apply it to every member. To organize loose threads, list with `allProjects` and group only threads that have no group. A thread in another group needs `ungroup` first.',
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    action: Schema.Literals(["group", "ungroup"]),
    group: Schema.optional(ThreadGroup),
  }),
})
  .annotate(Tool.Title, "Group a thread")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileThreadGroupsOff);

const queueEntry = Schema.Struct({
  queuedRunId: RunId,
  text: Schema.String,
  truncated: Schema.Boolean,
});
const QUEUE_READ_ACTIONS = ["list", "read"] as const;
const QueueTool = Tool.make("mn_queue", {
  ...commandTool,
  description:
    "Manage a thread's queued messages. Omit `threadId` for this thread. list: send order, paged by `cursor` and `limit`. read: up to 16,000 chars of one. edit: replace its `text`; attachments stay. cancel. reorder: before `beforeRunId` (null: end). promote_to_steer: steer active `targetRunId` with it now. Writes fail after it leaves the queue.",
  parameters: Schema.Struct({
    action: Schema.Literals([
      ...QUEUE_READ_ACTIONS,
      "edit",
      "cancel",
      "reorder",
      "promote_to_steer",
    ]),
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    queuedRunId: Schema.optional(RunId),
    text: Schema.optional(Schema.String.check(Schema.isMaxLength(100000))),
    beforeRunId: Schema.optional(Schema.NullOr(RunId)).annotateKey({ advertiseNull: true }),
    targetRunId: Schema.optional(RunId),
    cursor: Schema.optional(NonNegativeInt),
    limit: Schema.optional(clampedPositiveInt(100)),
  }),
  success: Schema.Union([
    Schema.Struct({ items: Schema.Array(queueEntry), nextCursor: Schema.NullOr(NonNegativeInt) }),
    queueEntry,
    OrchestrationV2DispatchCommandResult,
  ]),
}).annotate(Tool.Destructive, true);

const question = Schema.Struct({
  id: Schema.String,
  header: Schema.String,
  question: Schema.String,
  options: Schema.Array(
    Schema.Struct({
      label: Schema.String,
      description: Schema.String,
      value: Schema.optional(Schema.String),
      preview: Schema.optional(Schema.String),
    }),
  ),
  multiSelect: Schema.optional(Schema.Boolean),
  minSelections: Schema.optional(PositiveInt),
  allowCustomAnswer: Schema.optional(Schema.Boolean),
  initialAnswer: Schema.optional(Schema.String),
  required: Schema.optional(Schema.Boolean),
});
const PendingRequestTool = Tool.make("mn_pending_request", {
  ...commandTool,
  description:
    "Pending user questions in a thread. Omit `threadId` for this thread. list: their ids; approvals are not listed. read: one by `requestId`. respond: answer one with `answers`; this cannot approve a permission request.",
  parameters: Schema.Struct({
    action: Schema.Literals(["list", "read", "respond"]),
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    requestId: Schema.optional(RuntimeRequestId),
    answers: Schema.optional(ProviderUserInputAnswers),
  }),
  success: Schema.Union([
    Schema.Struct({ requestIds: Schema.Array(RuntimeRequestId) }),
    Schema.Struct({ requestId: RuntimeRequestId, questions: Schema.Array(question) }),
    OrchestrationV2DispatchCommandResult,
  ]),
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const threadConfiguration = Schema.Struct({
  threadId: ThreadId,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
});
const ThreadConfigureTool = Tool.make("mn_thread_configure", {
  ...commandTool,
  description:
    "Read or update a thread's model (`modelSelection`), `interactionMode`, or `runtimeMode` (cannot exceed caller/server ceiling). Omit `threadId` for this thread. Call with no mode/model fields to read.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    modelSelection: Schema.optional(OrchestratorMcpModelSelection),
    interactionMode: Schema.optional(ProviderInteractionMode),
    runtimeMode: Schema.optional(RuntimeMode),
  }),
  success: Schema.Union([threadConfiguration, OrchestrationV2DispatchCommandResult]),
  dependencies: [...commandTool.dependencies, ProviderRegistry.ProviderRegistry],
}).annotate(Tool.Destructive, true);

const ThreadTransferTool = Tool.make("mn_thread_transfer", {
  ...commandTool,
  description:
    "Move context between threads. Omit `threadId` for this thread. fork: copy it from `sourcePoint` (default latest stable run) into a new thread with the same setup; no turn runs yet. merge_back: merge it from `sourcePoint` into a related `targetThreadId` in the same project. status: its context transfers.",
  parameters: Schema.Struct({
    action: Schema.Literals(["fork", "merge_back", "status"]),
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    sourcePoint: Schema.optional(OrchestrationV2ThreadForkSourcePoint),
    targetThreadId: Schema.optional(ThreadId),
    title: Schema.optional(TrimmedNonEmptyString),
  }),
  success: Schema.Union([
    Schema.Struct({ sequence: NonNegativeInt, targetThreadId: ThreadId }),
    Schema.Struct({
      transfers: Schema.Array(
        Schema.Struct({
          id: OrchestrationV2ContextTransfer.fields.id,
          sourceThreadId: OrchestrationV2ContextTransfer.fields.sourceThreadId,
          targetThreadId: OrchestrationV2ContextTransfer.fields.targetThreadId,
          status: OrchestrationV2ContextTransfer.fields.status,
        }),
      ),
    }),
  ]),
}).annotate(Tool.Destructive, true);

const ThreadSearchTool = Tool.make("mn_thread_search", {
  ...commandTool,
  description:
    "Search threads by title, branch, PR, project, then message text, then commands agents ran, not their output. If a subagent wrote the match, read `subagentThreadId` for it. A `command` match has the `itemId` to read for its output. `projectId`: one project, else yours; `allProjects` searches every project. `includeArchived` also searches archived threads. `hasMore`: matches were left out, so narrow the query.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...OrchestrationSearchThreadsInput.fields,
    projectId: Schema.optional(ProjectId),
    allProjects: Schema.optional(Schema.Boolean),
    includeArchived: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    currentThreadId: Schema.optional(Schema.NullOr(ThreadId)),
    matches: Schema.Array(
      Schema.Struct({
        threadId: OrchestrationThreadSearchMatch.fields.threadId,
        subagentThreadId: Schema.optional(ThreadId),
        projectId: OrchestrationThreadSearchMatch.fields.projectId,
        title: Schema.String,
        link: Schema.optional(Schema.String),
        source: Schema.Literals(["title", "user", "assistant", "command"]),
        itemId: Schema.optional(TurnItemId),
        snippet: Schema.optional(OrchestrationThreadSearchMatch.fields.snippet),
        messageCreatedAt: Schema.optional(OrchestrationThreadSearchMatch.fields.messageCreatedAt),
        archived: Schema.optional(Schema.Boolean),
      }),
    ),
    hasMore: Schema.optional(Schema.Boolean),
  }),
  dependencies: [...commandTool.dependencies, ThreadSearch.ThreadSearch],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const ScheduledTaskRunTool = Tool.make("run_scheduled_task_now", {
  ...commandTool,
  description:
    "Run one scheduled task now. Needs a full-access or default caller. Returns its thread, or null if not started. Success means started, not finished.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    taskId: ScheduledTaskId,
  }),
  success: Schema.Struct({
    taskId: ScheduledTaskId,
    threadId: ScheduledTask.fields.threadId,
    link: Schema.optional(Schema.String),
    lastRunStatus: ScheduledTask.fields.lastRunStatus,
    lastRunQueued: ScheduledTask.fields.lastRunQueued,
    lastRunError: ScheduledTask.fields.lastRunError,
    runCount: NonNegativeInt,
    nextRunAt: ScheduledTask.fields.nextRunAt,
  }),
  dependencies: [...commandTool.dependencies, ScheduledTaskService.ScheduledTaskService],
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const SubmitOutputTool = Tool.make("mn_submit_output", {
  ...commandTool,
  description:
    "Return this turn's result as data, when the message asked for one. `json`: JSON text matching the schema it gave. A rejection says what did not fit; fix it and call again.",
  // Stored on the run, which every client of the thread holds.
  parameters: Schema.Struct({ json: Schema.String.check(Schema.isMaxLength(200000)) }),
  success: Schema.Struct({ runId: RunId }),
})
  // It writes only the caller's own run, so a read-only or plan-mode agent can still answer.
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const ThreadMoveWorkspaceTool = Tool.make("mn_thread_move_workspace", {
  ...commandTool,
  description:
    "Move an open thread into another registered project, No project (`scratch`), or directory, keeping files in place. Calling on this running thread defers until turn end. Directory moves require full-access.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    target: ThreadWorkspaceDestination,
  }),
  success: Schema.Struct({
    projectId: ProjectId,
    cwd: Schema.NullOr(Schema.String),
    movesWhenTurnEnds: Schema.Boolean,
  }),
})
  .annotate(Tool.Title, "Move thread workspace")
  .annotate(Tool.Destructive, true);

const ThreadDiffTool = Tool.make("mn_thread_diff", {
  ...commandTool,
  description:
    "Inspect diffs and branch commits for a thread or project checkout (`turn_diff`, `full_diff`, `branch_commits`, `diff_preview`, `diff_file`).",
  parameters: Schema.Struct({
    action: Schema.Literals([
      "turn_diff",
      "full_diff",
      "branch_commits",
      "diff_preview",
      "diff_file",
    ]),
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    projectId: Schema.optional(ProjectId),
    fromTurnCount: Schema.optional(NonNegativeInt),
    toTurnCount: Schema.optional(NonNegativeInt),
    baseRef: Schema.optional(GitRefName),
    headRef: Schema.optional(Schema.NullOr(GitRefName)),
    commitSha: Schema.optional(TrimmedNonEmptyString),
    sourceKind: Schema.optional(ReviewDiffPreviewSourceKind),
    changeType: Schema.optional(ReviewDiffChangeType),
    oldPath: Schema.optional(TrimmedNonEmptyString),
    newPath: Schema.optional(TrimmedNonEmptyString),
    ignoreWhitespace: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({ result: Schema.Unknown }),
})
  .annotate(Tool.Title, "Inspect thread or project diffs")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const ThreadCheckpointRollbackTool = Tool.make("mn_thread_checkpoint_rollback", {
  ...commandTool,
  description:
    "Roll back an idle thread to a prior checkpoint (`scopeId`, `checkpointId`), optionally restoring tracked files (`restoreFiles`). Omit `threadId` for another check after stop.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    scopeId: CheckpointScopeId,
    checkpointId: CheckpointId,
    restoreFiles: Schema.optional(Schema.Boolean),
  }),
})
  .annotate(Tool.Title, "Rollback thread checkpoint")
  .annotate(Tool.Destructive, true);

const ThreadInspectTool = Tool.make("mn_thread_inspect", {
  ...commandTool,
  description:
    "Inspect thread relationships and history (`family`, `worktree_threads`, `native_child_work`, `search_thread`, `checkpoints`, `archived_shell`).",
  parameters: Schema.Struct({
    action: Schema.Literals([
      "family",
      "worktree_threads",
      "native_child_work",
      "search_thread",
      "checkpoints",
      "archived_shell",
    ]),
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    projectId: Schema.optional(ProjectId),
    worktreePath: Schema.optional(TrimmedNonEmptyString),
    query: Schema.optional(TrimmedNonEmptyString),
    limit: Schema.optional(clampedPositiveInt(100)),
  }),
  success: Schema.Struct({ result: Schema.Unknown }),
})
  .annotate(Tool.Title, "Inspect thread structure and checkpoints")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const ThreadSessionsTool = Tool.make("mn_thread_sessions", {
  ...commandTool,
  description:
    "Scan recoverable provider agent sessions (`scan`) or import recent sessions into a registered project (`import`, needs `projectId`).",
  parameters: Schema.Struct({
    action: Schema.Literals(["scan", "import"]),
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
    expectedWorkspaceRoot: Schema.optional(AgentSessionImportInput.fields.expectedWorkspaceRoot),
  }),
  success: Schema.Struct({ result: Schema.Unknown }),
})
  .annotate(Tool.Title, "Scan or import provider sessions")
  .annotate(Tool.Destructive, true);

export const ThreadToolkit = Toolkit.make(
  ScheduledTaskRunTool,
  ThreadSearchTool,
  ThreadConfigureTool,
  ThreadTransferTool,
  ThreadOrganizeTool,
  ThreadGroupTool,
  ThreadMoveWorkspaceTool,
  ThreadDiffTool,
  ThreadCheckpointRollbackTool,
  ThreadInspectTool,
  ThreadSessionsTool,
  PendingRequestTool,
  QueueTool,
  SubmitOutputTool,
);
