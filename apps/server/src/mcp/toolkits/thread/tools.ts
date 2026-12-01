import {
  BoardSummaryOutputInput,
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
  OrchestrationV2DispatchCommandResult,
  ThreadId,
  RunId,
  NonNegativeInt,
  ProjectId,
  ProjectIconOverride,
  MAX_THREAD_FOLDER_MOVE_THREADS,
  ThreadFolder,
  ThreadFolderId,
  ThreadFolderName,
  ThreadFolderRule,
  ThreadSideTaskId,
  ThreadSideTaskPrompt,
  ThreadSideTaskReason,
  ThreadSideTaskTitle,
  clampedPositiveInt,
  BoardCardId,
  BoardCardDetails,
  BoardCardTitle,
  BoardColumn,
  BoardDueDate,
  BoardCardAcceptance,
  BoardDecision,
  BoardExecutor,
  BoardTaskStep,
  MAX_TASK_STEPS,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as ThreadFolderService from "../../../threadFolders/ThreadFolderService.ts";
import * as ThreadSideTaskService from "../../../threadSideTasks/ThreadSideTaskService.ts";
import * as BoardService from "../../../board/BoardService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const ThreadOrganizeTool = Tool.make("t3_thread_organize", {
  description:
    "Pin, snooze, settle, archive, or mark a thread unread. Omit `threadId` for this thread. `snooze` needs `snoozedUntil`. Settling this thread applies at turn end. A failed turn or queued message leaves it active.",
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
const queueEntry = Schema.Struct({
  queuedRunId: RunId,
  text: Schema.String,
  truncated: Schema.Boolean,
});
const QUEUE_READ_ACTIONS = ["list", "read"] as const;
const QueueTool = Tool.make("t3_queue", {
  ...commandTool,
  description:
    "Manage a thread's queued messages. Omit `threadId` for this thread. list: send order, paged by `cursor` and `limit`. read: up to 16,000 chars of one. edit: replace its `text`; attachments stay. cancel. reorder: before `beforeRunId`, or to the end with null. promote_to_steer: send it now as steering to active `targetRunId`. Writes fail once the run is no longer queued.",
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
    beforeRunId: Schema.optional(Schema.NullOr(RunId)),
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
    modelSelection: Schema.optional(ModelSelection),
  }),
  success: Schema.Union([threadConfiguration, OrchestrationV2DispatchCommandResult]),
  dependencies: [...commandTool.dependencies, ProviderRegistry.ProviderRegistry],
}).annotate(Tool.Destructive, true);

const ThreadTransferTool = Tool.make("t3_thread_transfer", {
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
    lastRunError: ScheduledTask.fields.lastRunError,
    runCount: NonNegativeInt,
    nextRunAt: ScheduledTask.fields.nextRunAt,
  }),
  dependencies: [...commandTool.dependencies, ScheduledTaskService.ScheduledTaskService],
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const ThreadFolderTool = Tool.make("t3_thread_folder", {
  description:
    'Sidebar folders that group T3 Code threads (not filesystem directories); "a folder of my X threads" means one, so find the threads with t3_thread_search or t3_thread_list. Folders nest two levels at most: a top-level folder can hold subfolders. Actions: list, create (name; parentFolderId makes a subfolder of a top-level folder), update/delete (folderId; delete moves its subfolders to the top level, threads are kept), reorder (folderId before sibling beforeFolderId; null=end), nest (folderId into top-level parentFolderId; null=top level), move (threadIds default this thread, folderId null=out), apply_rule (folderId: add related unsettled threads now). folderPath / parentFolderPath ("Parent / Child", as list shows names) can stand in for folderId / parentFolderId. create/update: icon (Lucide name + color; create picks one from the name), rule, autoFile (true to auto-file new threads); null clears icon/rule. Rules: group by branch = one folder per branch, branches:[branch]; {smart:true} files by folder name meaning; worktree X = {worktrees:[X]}; smart, branches, and worktrees combine as any-of; a matching subfolder wins over its parent.',
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    action: Schema.Literals([
      "list",
      "create",
      "update",
      "delete",
      "move",
      "reorder",
      "nest",
      "apply_rule",
    ]),
    folderId: Schema.optional(Schema.NullOr(ThreadFolderId)),
    folderPath: Schema.optional(Schema.String),
    parentFolderId: Schema.optional(Schema.NullOr(ThreadFolderId)),
    parentFolderPath: Schema.optional(Schema.String),
    beforeFolderId: Schema.optional(Schema.NullOr(ThreadFolderId)),
    rule: Schema.optional(Schema.NullOr(ThreadFolderRule)),
    autoFile: Schema.optional(Schema.Boolean),
    name: Schema.optional(ThreadFolderName),
    icon: Schema.optional(Schema.NullOr(ProjectIconOverride)),
    threadIds: Schema.optional(
      Schema.Array(ThreadId).check(Schema.isMaxLength(MAX_THREAD_FOLDER_MOVE_THREADS)),
    ),
  }),
  success: Schema.Struct({
    folderId: Schema.optional(ThreadFolderId),
    folders: Schema.Array(ThreadFolder),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...commandTool.dependencies, ThreadFolderService.ThreadFolderService],
})
  .annotate(Tool.Title, "Organize sidebar folders")
  .annotate(Tool.Destructive, true);

const SuggestTaskTool = Tool.make("suggest_task", {
  description:
    "Offer the user a side task: work worth doing outside your current task, such as a bug, cleanup or follow-up you noticed. It waits in this thread's overview panel, where the user can start it in a new thread or hand it back to you. One task per call. `prompt` must stand alone for an agent that has not seen this thread: what, where, why, and how to check it. Not for steps of your current task or work the user asked you to do.",
  parameters: Schema.Struct({
    title: ThreadSideTaskTitle,
    prompt: ThreadSideTaskPrompt,
    /** Why it matters, in a sentence. */
    reason: Schema.optional(ThreadSideTaskReason),
  }),
  success: Schema.Struct({ taskId: ThreadSideTaskId, pending: NonNegativeInt }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...commandTool.dependencies, ThreadSideTaskService.ThreadSideTaskService],
})
  .annotate(Tool.Title, "Suggest a side task")
  .annotate(Tool.Destructive, false);

const BoardAddCardTool = Tool.make("board_add_card", {
  description:
    'Put a card on the user\'s board, their list of notes and work to track ("add to the board", "记到看板"). Only when the user asks. The card goes in this thread\'s project. The thread\'s first card links this thread by default, so the card follows its progress; `attach: false` skips that, `attach: true` moves the thread onto the new card.',
  parameters: Schema.Struct({
    title: BoardCardTitle,
    /** Markdown; `- [ ]` lines become a checklist. */
    details: Schema.optional(BoardCardDetails),
    /** YYYY-MM-DD in the user's time zone. */
    dueDate: Schema.optional(BoardDueDate),
    column: Schema.optional(BoardColumn),
    attach: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({ cardId: BoardCardId, attached: Schema.Boolean }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...commandTool.dependencies, BoardService.BoardService],
})
  .annotate(Tool.Title, "Add a board card")
  .annotate(Tool.Destructive, false);

const BoardTaskRef = TrimmedNonEmptyString.check(Schema.isMaxLength(40));
const BoardTaskFields = {
  title: BoardCardTitle,
  /** Markdown: what to do and where. */
  details: Schema.optional(BoardCardDetails),
  /** Markdown: what has to be true for it to count as done. */
  acceptance: Schema.optional(BoardCardAcceptance),
  /** "human" for steps the user does or checks themselves. Default "agent". */
  executor: Schema.optional(BoardExecutor),
};
const BoardSummaryFields = {
  /** One line: what came of it. */
  headline: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  /** Markdown: what was done. */
  did: Schema.String.check(Schema.isMaxLength(20_000)),
  decisions: Schema.optional(Schema.Array(BoardDecision).check(Schema.isMaxLength(50))),
  /** Approaches tried or weighed and dropped, and why. */
  rejected: Schema.optional(Schema.String.check(Schema.isMaxLength(10_000))),
  /** What is left for later. */
  openItems: Schema.optional(Schema.String.check(Schema.isMaxLength(10_000))),
  /**
   * Files the work produced, relative to this thread's checkout or absolute. `doc: true` for
   * documents worth keeping (a design, a report); the board keeps a copy of those.
   */
  outputs: Schema.optional(Schema.Array(BoardSummaryOutputInput).check(Schema.isMaxLength(50))),
};
const BoardReadyTask = Schema.Struct({
  cardId: BoardCardId,
  title: Schema.String,
  executor: BoardExecutor,
});

const BoardProposePlanTool = Tool.make("board_propose_plan", {
  description:
    "Split work into a requirement and its tasks on the user's board, when the user asks you to plan or break down work (\"拆一下\", \"split this into steps\"). The requirement is this thread's card (its requirement if the card is a task), or `requirementId`; a thread on no card gets a new card titled `title`, attached to this thread. Keep tasks few and coarse: a task is a piece of work one thread or the user does and is checked on its own. Its `steps` are its stages, in order: usually 3 to 8, each a stage that can be checked once done, with a short `doneWhen` (merge small actions into one stage; never write one step per arrow of \'A → B → C\'; at most 12). Keep steps out of `details`, which holds only what to know besides them (constraints, approvals). Examples of a stage and its `doneWhen`: ('Open the PR' / 'PR is open', 'Wait for CI' / 'CI is green'). A user approval is a task of its own (`executor: \"human\"`) only when another task must wait for it; otherwise it is a step. `acceptance` is one sentence: the result the whole task must reach. A requirement's agent tasks are done one after another in its own thread, in plan order, each starting once what its `waitsOn` names (a `ref` in this call or a card id) is done. A piece that is a deliverable of its own, checked on its own, and needs several tasks of its own (not merely many steps) can be a sub-requirement: an item with `subRequirement: true` and no steps, whose tasks are the items with `partOf` set to its ref. It runs in a thread of its own, alongside; its `waitsOn` names tasks of this requirement it starts after, the tasks of this requirement that need its result name its ref in `waitsOn`, and its own tasks wait only on each other. Everything else is an ordinary task. Usual shapes: building software goes design, then the user confirms it, then implementation (often in parallel), then the user's acceptance; research goes question, then gathering sources, then a conclusion; learning goes outline, then chapters in order, then a review. Tasks for a requirement already under way apply at once. A plan for new work, or for splitting a card that has no tasks yet, is a draft the user confirms on the board, which opens beside this thread (`draft: true`); tell the user it waits for them there. A new draft replaces the requirement's earlier one. To change a plan after the user's feedback, send the whole new plan with `revise: true`: it replaces the draft, and is refused if the user already confirmed or turned it down; then ask the user before changing tasks on the board.",
  parameters: Schema.Struct({
    requirementId: Schema.optional(BoardCardId),
    /** Title for a new requirement card, used only when this thread has no card. */
    title: Schema.optional(BoardCardTitle),
    /** This plan revises one that waits for the user; refused once it no longer does. */
    revise: Schema.optional(Schema.Boolean),
    tasks: Schema.Array(
      Schema.Struct({
        ref: BoardTaskRef,
        ...BoardTaskFields,
        waitsOn: Schema.optional(Schema.Array(Schema.String).check(Schema.isMaxLength(20))),
        /** This item is a sub-requirement: a card of its own, with the items naming it in `partOf`. */
        subRequirement: Schema.optional(Schema.Boolean),
        /** The ref of the sub-requirement in this plan this task belongs to. */
        partOf: Schema.optional(BoardTaskRef),
        steps: Schema.optional(
          Schema.Array(
            Schema.Struct({
              text: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
              doneWhen: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
            }),
          ).check(Schema.isMaxLength(MAX_TASK_STEPS)),
        ),
      }),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
  }),
  success: Schema.Struct({
    requirementId: BoardCardId,
    /** The plan waits for the user to confirm it on the board. */
    draft: Schema.Boolean,
    tasks: Schema.Array(Schema.Struct({ ref: Schema.String, cardId: BoardCardId })),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...commandTool.dependencies, BoardService.BoardService],
})
  .annotate(Tool.Title, "Plan a requirement's tasks")
  .annotate(Tool.Destructive, false);

const BoardAddTaskTool = Tool.make("board_add_task", {
  description:
    "Add one task to the requirement this thread works on, when you or the user find a step it still needs (a follow-up, a missing piece, \"add a task after this one\"). It applies at once. `waitsOn`: card ids that must finish first; `blocks`: card ids of existing tasks that should wait for this one. Without `requirementId`, uses this thread's card's requirement. Without `blocks`, tasks waiting on the task this thread works on also wait on the new one. The user can take an added task back until it starts. When this thread's card has no tasks yet, it becomes a requirement: the work so far moves to a first task (`firstTaskId`, still this thread's) and the new task waits on it. For work outside this requirement, use suggest_task instead.",
  parameters: Schema.Struct({
    requirementId: Schema.optional(BoardCardId),
    ...BoardTaskFields,
    waitsOn: Schema.optional(Schema.Array(BoardCardId).check(Schema.isMaxLength(20))),
    blocks: Schema.optional(Schema.Array(BoardCardId).check(Schema.isMaxLength(20))),
  }),
  success: Schema.Struct({
    cardId: BoardCardId,
    requirementId: BoardCardId,
    /** Set when the card turned into a requirement: the task now holding the work so far. */
    firstTaskId: Schema.optional(BoardCardId),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...commandTool.dependencies, BoardService.BoardService],
})
  .annotate(Tool.Title, "Add a task")
  .annotate(Tool.Destructive, false);

const BoardStartTaskTool = Tool.make("board_start_task", {
  description:
    "Work on a ready task in this thread: the board shows it in progress with this thread on it. Without `cardId`, takes the first ready agent task of this thread's requirement. Returns the task brief: what to do, what done means, and the summaries of the tasks before it. Finish one task with board_complete_task before starting the next.",
  parameters: Schema.Struct({ cardId: Schema.optional(BoardCardId) }),
  success: Schema.Struct({ cardId: BoardCardId, title: Schema.String, brief: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...commandTool.dependencies, BoardService.BoardService],
})
  .annotate(Tool.Title, "Start a task")
  .annotate(Tool.Destructive, false);

const BoardSetStepsTool = Tool.make("board_set_steps", {
  description:
    "Show the user how far this thread's board task is: your steps for it, in order, each `pending`, `running` (the one you are on) or `done`. Start from the steps planned in your task brief, keeping their wording and `doneWhen` (more than 12 still to do: merge those into a few stages first); with none, list your own before you start: usually 3 to 8 stages, each one that can be checked once done and with a short `doneWhen`, the small actions inside a stage not listed (more than 12 steps still to do is refused). Call again with the whole list whenever a step starts or finishes, or when steps change or more work turns up; leave out only steps you no longer mean to do. Mark a step done once its `doneWhen` holds, with what came of it in `result` when there is something to note (a PR number, a version). Steps already done stay on the board even if left out. Without `cardId`, updates this thread's card. A step is part of this task; work to be delivered on its own goes to board_add_task instead.",
  parameters: Schema.Struct({
    cardId: Schema.optional(BoardCardId),
    steps: Schema.Array(BoardTaskStep).check(Schema.isMaxLength(MAX_TASK_STEPS)),
  }),
  success: Schema.Struct({ cardId: BoardCardId, steps: Schema.Array(BoardTaskStep) }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...commandTool.dependencies, BoardService.BoardService],
})
  .annotate(Tool.Title, "Update task steps")
  .annotate(Tool.Destructive, false);

const BoardCompleteTaskTool = Tool.make("board_complete_task", {
  description:
    "Finish the board task this thread is on and leave its summary, so the user can later see what was done and why. Call it once the task's work is done, not for progress along the way. Without `cardId`, finishes this thread's card. `decisions` are the choices you made, each with its reason. List the files you produced in `outputs`, marking documents `doc: true`. The board records the branch, commits and time itself. When later tasks start in worktrees of their own, they only see what is committed: the call is refused while this checkout has uncommitted changes, so commit this task's work first. Returns the tasks of the requirement that can start now. With `autoAdvance`, the board sends the next agent task to the requirement's own thread by itself: end your turn instead of starting it.",
  parameters: Schema.Struct({
    cardId: Schema.optional(BoardCardId),
    ...BoardSummaryFields,
    leaveUncommitted: Schema.optional(Schema.Boolean).annotate({
      description:
        "Finish even though the checkout has uncommitted changes. Only when those changes are not this task's work.",
    }),
  }),
  success: Schema.Struct({
    cardId: BoardCardId,
    ready: Schema.Array(BoardReadyTask),
    /** The requirement starts its ready agent tasks itself. */
    autoAdvance: Schema.Boolean,
    /** Outputs that were not found on disk; check their paths. */
    missingOutputs: Schema.optional(Schema.Array(Schema.String)),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    ...commandTool.dependencies,
    BoardService.BoardService,
    ProjectService.ProjectService,
    GitVcsDriver.GitVcsDriver,
    FileSystem.FileSystem,
    Path.Path,
  ],
})
  .annotate(Tool.Title, "Complete a task")
  .annotate(Tool.Destructive, false);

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

const BoardCardBrief = Schema.Struct({
  cardId: BoardCardId,
  title: Schema.String,
  column: BoardColumn,
  /** The requirement a task belongs to; null for a top-level card. */
  requirementId: Schema.NullOr(BoardCardId),
  /** The requirement a sub-requirement is part of. */
  partOfCardId: Schema.NullOr(BoardCardId),
  executor: BoardExecutor,
  archived: Schema.Boolean,
  draft: Schema.Boolean,
  /** Its live tasks, for a requirement. */
  tasks: Schema.Number,
  waitsOn: Schema.Array(BoardCardId),
});

const BoardFindCardsTool = Tool.make("board_find_cards", {
  description:
    "Look up cards on the user's board, to find the one the user means before changing it. `query` matches titles, ignoring case; `requirementId` lists that requirement's tasks and sub-requirements; archived cards only with `archived: true`. Newest first.",
  parameters: Schema.Struct({
    query: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
    requirementId: Schema.optional(BoardCardId),
    archived: Schema.optional(Schema.Boolean),
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  }),
  success: Schema.Struct({ cards: Schema.Array(BoardCardBrief) }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...commandTool.dependencies, BoardService.BoardService],
})
  .annotate(Tool.Title, "Find board cards")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const BoardUpdateCardTool = Tool.make("board_update_card", {
  description:
    "Change a card on the board when the user asks: its title, details, acceptance, due or start date, who does it, or what it waits on. Without `cardId`, this thread's card. Fields left out stay; `null` clears a date. `addWaitsOn` / `removeWaitsOn` change what it waits on and keep the rest; a circle, or a task waiting outside its requirement other than on a top-level card, is refused. Never lower a task's acceptance to make your own work pass.",
  parameters: Schema.Struct({
    cardId: Schema.optional(BoardCardId),
    title: Schema.optional(BoardCardTitle),
    details: Schema.optional(BoardCardDetails),
    acceptance: Schema.optional(BoardCardAcceptance),
    dueDate: Schema.optional(Schema.NullOr(BoardDueDate)),
    startDate: Schema.optional(Schema.NullOr(BoardDueDate)),
    executor: Schema.optional(BoardExecutor),
    addWaitsOn: Schema.optional(Schema.Array(BoardCardId).check(Schema.isMaxLength(20))),
    removeWaitsOn: Schema.optional(Schema.Array(BoardCardId).check(Schema.isMaxLength(20))),
  }),
  success: Schema.Struct({
    cardId: BoardCardId,
    title: Schema.String,
    waitsOn: Schema.Array(BoardCardId),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...commandTool.dependencies, BoardService.BoardService],
})
  .annotate(Tool.Title, "Change a board card")
  .annotate(Tool.Destructive, false);

const BoardCardActionTool = Tool.make("board_card_action", {
  description:
    "Move, send back, delete or restore a card when the user asks. `move` puts it in `column` (todo, doing or review); finishing a task goes through board_complete_task or the user. `send_back` returns it to doing, or to waiting when no thread is on it any more, and gives the `threadId` that worked on it: tell that thread what is missing with t3_thread_send. `delete` archives it: a requirement takes its tasks along, its threads keep running, and the user can restore it from the board's archive, so it needs no confirmation; a task in a plan still waiting for the user is removed outright. `restore` brings back an archived card and what was archived with it. Without `cardId`, this thread's card. Only act on the card the user meant: with several of the same name, ask which.",
  parameters: Schema.Struct({
    cardId: Schema.optional(BoardCardId),
    action: Schema.Literals(["move", "send_back", "delete", "restore"]),
    column: Schema.optional(Schema.Literals(["todo", "doing", "review"])),
  }),
  success: Schema.Struct({
    cardId: BoardCardId,
    column: Schema.NullOr(BoardColumn),
    archived: Schema.Boolean,
    /** Gone for good: a planned task removed before the user confirmed it. */
    removed: Schema.Boolean,
    /** Its tasks that were archived or restored with it. */
    alongWith: Schema.Number,
    /** For `send_back`: the thread that worked on it, to tell what is missing. */
    threadId: Schema.optional(ThreadId),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...commandTool.dependencies, BoardService.BoardService],
})
  .annotate(Tool.Title, "Move, delete or restore a board card")
  .annotate(Tool.Destructive, false);

const BoardDeletePermanentlyTool = Tool.make("board_delete_permanently", {
  description:
    'Delete an archived card for good, with its tasks, their summaries and links; its threads stay. Only when the user says to delete it permanently; a plain "delete" is board_card_action\'s `delete`. It cannot be undone.',
  parameters: Schema.Struct({ cardId: BoardCardId }),
  success: Schema.Struct({ cardId: BoardCardId, deleted: Schema.Number }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...commandTool.dependencies, BoardService.BoardService],
})
  .annotate(Tool.Title, "Delete a board card permanently")
  .annotate(Tool.Destructive, true);

export const ThreadToolkit = Toolkit.make(
  ScheduledTaskRunTool,
  ThreadSearchTool,
  ThreadConfigureTool,
  ThreadTransferTool,
  ThreadOrganizeTool,
  ThreadFolderTool,
  SuggestTaskTool,
  BoardAddCardTool,
  BoardProposePlanTool,
  BoardAddTaskTool,
  BoardStartTaskTool,
  BoardSetStepsTool,
  BoardCompleteTaskTool,
  BoardFindCardsTool,
  BoardUpdateCardTool,
  BoardCardActionTool,
  BoardDeletePermanentlyTool,
  PendingRequestTool,
  QueueTool,
  SubmitOutputTool,
);
