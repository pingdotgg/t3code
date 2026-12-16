import {
  BotRouterInboxIssueCreatePayload,
  BotRouterOverviewSnapshot,
  BotWatchdogSnapshot,
  DeliverySummary,
  OrchestratorMcpEnvironmentTarget,
  ScheduledTaskId,
  ScheduledTask,
  OrchestrationSearchThreadsInput,
  OrchestrationThreadSearchMatch,
  OrchestrationV2ThreadForkSourcePoint,
  OrchestrationV2ContextTransfer,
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
  OrchestrationV2ShellThreadStatus,
  ThreadGroup,
  ThreadId,
  RunId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  WorkItem,
  WorkItemId,
  WorkItemPriority,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
  IssueTrackerKind,
  clampedPositiveInt,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ServerConfig from "../../../config.ts";

import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const ThreadOrganizeTool = Tool.make("t3_thread_organize", {
  description:
    "Pin, snooze, settle, archive, or mark a thread unread. Omit `threadId` for this thread, `snoozedUntil` to never wake. Settling this thread applies at turn end. A failed turn or queued message leaves it active.",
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
      "archive",
      "unarchive",
      "mark_unread",
    ]),
    snoozedUntil: Schema.optional(IsoDateTime),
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
const ThreadGroupTool = Tool.make("t3_thread_group", {
  ...commandTool,
  description:
    'Put a thread in a group, or take it out. Omit `threadId` for this thread. `group` needs `group` {id, name, icon?}: threads that share an id form one group across projects and machines. Reuse a group by passing its id, name and icon exactly as `t3_thread_list` shows them, or use a new UUID and a short topic name. For a new group, set `icon` {kind: "lucide", name, color}: the Lucide name that best fits the work (any name on lucide.dev, such as credit-card, flask-conical or rocket) and a color other groups do not use. Changing a group\'s name or icon updates one thread: apply it to every member. To organize loose threads, list with `allProjects` and group only threads that have no group. A thread in another group needs `ungroup` first.',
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
const QueueTool = Tool.make("t3_queue", {
  ...commandTool,
  description:
    "Queued messages; omitted `threadId`: this thread. list: send order, `cursor`/`limit` pages. read: up to 16,000 chars. edit: replace `text`, keep attachments. cancel. reorder: before `beforeRunId`, null for end. promote_to_steer: steer active `targetRunId` now. Writes fail once unqueued.",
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
const PendingRequestTool = Tool.make("t3_pending_request", {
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
const ThreadConfigureTool = Tool.make("t3_thread_configure", {
  ...commandTool,
  description:
    "Read a thread's provider, model, and modes, or set its provider, model, and options with `modelSelection`. Omit `threadId` for this thread. Permission modes stay. Values from `orchestrator_capabilities`.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    modelSelection: Schema.optional(OrchestratorMcpModelSelection),
  }),
  success: Schema.Union([threadConfiguration, OrchestrationV2DispatchCommandResult]),
  dependencies: [...commandTool.dependencies, ProviderRegistry.ProviderRegistry],
}).annotate(Tool.Destructive, true);

const ThreadTransferTool = Tool.make("t3_thread_transfer", {
  ...commandTool,
  description:
    "Move context; omitted `threadId`: this thread. fork: copy `sourcePoint` (default latest stable run) to new thread, same setup, no turn yet. merge_back: merge `sourcePoint` into related `targetThreadId` in same project. status: its transfers.",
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

const ThreadSearchTool = Tool.make("t3_thread_search", {
  ...commandTool,
  description:
    "Search active threads by title, branch, PR, project, then message text. Skips subagent threads. `projectId`: one project, else yours, else all outside a thread. Not exhaustive.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...OrchestrationSearchThreadsInput.fields,
    projectId: Schema.optional(ProjectId),
  }),
  success: Schema.Struct({
    currentThreadId: Schema.optional(Schema.NullOr(ThreadId)),
    matches: Schema.Array(
      Schema.Struct({
        threadId: OrchestrationThreadSearchMatch.fields.threadId,
        projectId: OrchestrationThreadSearchMatch.fields.projectId,
        title: Schema.String,
        link: Schema.optional(Schema.String),
        source: Schema.Literals(["title", "user", "assistant"]),
        snippet: Schema.optional(OrchestrationThreadSearchMatch.fields.snippet),
        messageCreatedAt: Schema.optional(OrchestrationThreadSearchMatch.fields.messageCreatedAt),
      }),
    ),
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

const SubmitOutputTool = Tool.make("t3_submit_output", {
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

const ThreadWatchTool = Tool.make("t3_thread_watch", {
  ...commandTool,
  description:
    "Manage Bot thread supervision. list: show global supervision mode, watched threads, and excluded threads. watch: supervise `threadId` (default: this thread). unwatch: exclude `threadId` from Bot supervision.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    action: Schema.Literals(["watch", "unwatch", "list"]),
    threadId: Schema.optional(ThreadId),
  }),
  success: Schema.Struct({
    globalSupervision: Schema.Boolean,
    watchedThreadIds: Schema.Array(ThreadId),
    excludedThreadIds: Schema.Array(ThreadId),
  }),
  dependencies: [...commandTool.dependencies, ServerSettings.ServerSettingsService],
})
  .annotate(Tool.Title, "Manage Bot thread watch list")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.botCallersOnly);

const ThreadBotStatusTool = Tool.make("t3_bot_status", {
  ...commandTool,
  description:
    "Return Bot settings, up to 50 prioritized supervised threads (attention, active, failed, watched PRs), MEMORY.md, live delivery blockers, and open zero-form Todos. Do not poll; call when you need the current state.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
  }),
  success: Schema.Struct({
    enabled: Schema.Boolean,
    botName: Schema.String,
    botThreadId: Schema.NullOr(ThreadId),
    globalSupervision: Schema.Boolean,
    autoRemediate: Schema.Boolean,
    watchedThreadIds: Schema.Array(ThreadId),
    excludedThreadIds: Schema.Array(ThreadId),
    supervisedThreads: Schema.Array(
      Schema.Struct({
        threadId: ThreadId,
        projectId: ProjectId,
        title: Schema.String,
        link: Schema.String,
        branch: Schema.NullOr(Schema.String),
        status: OrchestrationV2ShellThreadStatus,
        hasPendingApprovals: Schema.Boolean,
        hasPendingUserInput: Schema.Boolean,
        watchedPullRequests: Schema.Array(
          Schema.Struct({
            repository: Schema.String,
            number: Schema.Int,
            url: Schema.String,
          }),
        ),
        updatedAt: IsoDateTime,
      }),
    ),
    memory: Schema.Struct({
      path: Schema.String,
      exists: Schema.Boolean,
      content: Schema.NullOr(Schema.String),
    }),
    watchdog: Schema.NullOr(BotWatchdogSnapshot),
    /** Absent on older servers that predate supervision lanes. */
    routerOverview: Schema.optional(Schema.NullOr(BotRouterOverviewSnapshot)),
    /** Absent on older servers that predate delivery blockers. */
    deliveryBlockers: Schema.optional(
      Schema.Array(
        Schema.Struct({
          workItemId: Schema.String,
          projectId: ProjectId,
          title: Schema.String,
          provider: Schema.Literals(["github", "meituan"]),
          issueId: Schema.String,
          issueUrl: Schema.String,
          reason: Schema.Literals([
            "needs_confirmation",
            "awaiting_plan",
            "missing_completion_state",
            "sync_error",
            "delivery_exception",
          ]),
          progress: DeliverySummary.fields.progress,
          summary: Schema.String,
          version: Schema.Int,
          scopeRevision: Schema.Int,
          requiredPullRequests: Schema.Int,
          mergedPullRequests: Schema.Int,
          changedServices: Schema.Int,
          releasedServices: Schema.Int,
          threadIds: Schema.Array(ThreadId),
          updatedAt: IsoDateTime,
        }),
      ),
    ),
    /** Absent on older servers that predate zero-form Todos. */
    todos: Schema.optional(
      Schema.Array(
        Schema.Struct({
          workItemId: Schema.String,
          projectId: ProjectId,
          title: Schema.String,
          status: Schema.Literals(["todo", "in_progress", "in_review", "done"]),
          priority: Schema.Literals(["P0", "P1", "P2", "P3"]),
          threadIds: Schema.Array(ThreadId),
          updatedAt: IsoDateTime,
        }),
      ),
    ),
  }),
  dependencies: [
    ...commandTool.dependencies,
    ServerSettings.ServerSettingsService,
    ServerConfig.ServerConfig,
    FileSystem.FileSystem,
    Path.Path,
  ],
})
  .annotate(Tool.Title, "Get Bot fleet status")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.botCallersOnly);

const BotTodoTool = Tool.make("t3_bot_todo", {
  ...commandTool,
  description:
    "The Bot's zero-form Todo list. create: `{ title, projectId?, description?, priority? }`. list: open Todos without external delivery. start: launch a top-level development thread from `{ id, projectId?, prompt?, workspaceStrategy? }` and move it to in_progress. archive/unarchive: `{ id }`. Omit `projectId` to use the Bot thread's project.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    action: Schema.Literals(["create", "list", "start", "archive", "unarchive"]),
    id: Schema.optional(WorkItemId),
    projectId: Schema.optional(ProjectId),
    title: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(300))),
    description: Schema.optional(Schema.String.check(Schema.isMaxLength(16_000))),
    priority: Schema.optional(WorkItemPriority),
    prompt: Schema.optional(Schema.String.check(Schema.isMaxLength(100_000))),
    workspaceStrategy: Schema.optional(OrchestrationV2ThreadLaunchWorkspaceStrategy),
    includeDone: Schema.optional(Schema.Boolean),
    limit: Schema.optional(clampedPositiveInt(100)),
  }),
  success: Schema.Union([
    // Most specific first: an encoded union keeps only the first matching shape's fields.
    Schema.Struct({ item: WorkItem, threadId: ThreadId, link: Schema.String }),
    Schema.Struct({ items: Schema.Array(WorkItem) }),
    Schema.Struct({ item: WorkItem }),
  ]),
})
  .annotate(Tool.Title, "Manage Bot Todos")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.botCallersOnly);

const BotProposeIssueTool = Tool.make("t3_bot_propose_issue", {
  ...commandTool,
  description:
    "Propose or create one external issue for a project. Without `confirmed: true` this only creates an `issue_create_confirm` card in the Router inbox and never files anything; after the user confirms, call again with `confirmed: true` (or let the inbox's Confirm create button run it). Supports Meituan ONES and GitHub/GitLab/Linear.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: ProjectId,
    title: TrimmedNonEmptyString.check(Schema.isMaxLength(300)),
    body: Schema.optional(Schema.String.check(Schema.isMaxLength(16_000))),
    tracker: Schema.optional(IssueTrackerKind),
    scope: Schema.optional(TrimmedNonEmptyString),
    host: Schema.optional(TrimmedNonEmptyString),
    labels: Schema.optional(Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(50))),
    assignees: Schema.optional(Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(25))),
    sourceThreadId: Schema.optional(ThreadId),
    workItemId: Schema.optional(WorkItemId),
    confirmed: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Union([
    Schema.Struct({
      status: Schema.Literal("pending_confirmation"),
      inboxItemId: Schema.String,
      proposal: BotRouterInboxIssueCreatePayload,
    }),
    Schema.Struct({
      status: Schema.Literal("created"),
      workItemId: Schema.NullOr(Schema.String),
      issueUrl: Schema.NullOr(Schema.String),
      threadId: Schema.NullOr(ThreadId),
      sideChatThreadId: Schema.NullOr(ThreadId),
      message: Schema.NullOr(Schema.String),
    }),
  ]),
})
  .annotate(Tool.Title, "Propose an external issue")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.botCallersOnly);

const BotLaneEscalateTool = Tool.make("t3_bot_lane_escalate", {
  ...commandTool,
  description:
    "Supervision lanes only: report one verified milestone (`kind: milestone_ready`) or a blocker needing user confirmation (`kind: blocker`) to the main Bot Router. Stay silent during intermediate work; never use `t3_thread_send` to message the Router directly.",
  parameters: Schema.Struct({
    kind: Schema.Literals(["milestone_ready", "blocker"]),
    summary: TrimmedNonEmptyString.check(Schema.isMaxLength(280)),
    detail: Schema.optional(Schema.String.check(Schema.isMaxLength(2_000))),
    sourceRunId: Schema.optional(RunId),
  }),
  success: Schema.Struct({
    escalated: Schema.Boolean,
    reason: Schema.Literals([
      "escalated",
      "duplicate",
      "superseded",
      "invalid_lane",
      "disabled",
      "not_supervised",
      "unavailable",
      "dispatch_failed",
    ]),
    targetThreadId: Schema.NullOr(ThreadId),
    message: Schema.String,
  }),
})
  .annotate(Tool.Title, "Escalate from supervision lane")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.botLaneCallersOnly);

export const ThreadToolkit = Toolkit.make(
  ScheduledTaskRunTool,
  ThreadSearchTool,
  ThreadConfigureTool,
  ThreadTransferTool,
  ThreadOrganizeTool,
  ThreadWatchTool,
  ThreadBotStatusTool,
  BotTodoTool,
  BotProposeIssueTool,
  BotLaneEscalateTool,

  ThreadGroupTool,
  PendingRequestTool,
  QueueTool,
  SubmitOutputTool,
);
