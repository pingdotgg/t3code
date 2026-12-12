import {
  BotAppearance,
  BotAppearanceStyle,
  BotMemoryMode,
  BotPortraitId,
  TASK_CREATE_BATCH_LIMIT,
  TASK_STATUS_RENAME_IDS_LIMIT,
} from "@t3tools/tasks-contracts/v1";

import type { TaskToolSpec } from "./TaskToolTypes.ts";

const object = (
  properties: Record<string, unknown>,
  required: ReadonlyArray<string> = [],
): Record<string, unknown> => ({
  type: "object",
  additionalProperties: false,
  properties,
  ...(required.length > 0 ? { required } : {}),
});

const id = { type: "string", minLength: 1 } as const;
const tags = { type: "array", items: id } as const;
const modelSelection = object(
  {
    instanceId: id,
    model: id,
    options: {
      type: "array",
      items: object({ id, value: { type: ["string", "boolean"] } }, ["id", "value"]),
    },
  },
  ["instanceId", "model"],
);

const botRuntimeMode = {
  type: "string",
  enum: ["approval-required", "auto-accept-edits", "auto", "full-access"],
} as const;
const interactionMode = {
  type: "string",
  enum: ["default", "plan"],
} as const;
const literals = (values: ReadonlyArray<string>) => ({ type: "string", enum: [...values] });
const botAppearance = {
  ...object(
    {
      style: literals(BotAppearanceStyle.literals),
      portrait: literals(BotPortraitId.literals),
      shape: literals(BotAppearance.fields.shape.literals),
      color: literals(BotAppearance.fields.color.literals),
      accessory: literals(BotAppearance.fields.accessory.literals),
    },
    ["shape", "color", "accessory"],
  ),
  type: ["object", "null"],
  description:
    "The bot's face: a portrait (style portrait) or a shape character (style character). Leave it out for the default look; null resets it.",
};
/** bot_create's and bot_update's settings besides id, name and instructions. */
const botFields = {
  projectId: {
    ...id,
    description:
      "The bot's working project, where its chat lives. Without it and workspaceRoot, the calling chat's project.",
  },
  workspaceRoot: id,
  modelSelection,
  modelAlias: id,
  role: id,
  runtimeMode: {
    ...botRuntimeMode,
    description:
      "The permissions of the bot's chat and background tasks. Leave it out for full-access, the default for a new bot.",
  },
  interactionMode,
  appearance: botAppearance,
  memoryMode: {
    ...literals(BotMemoryMode.literals),
    description:
      "Who keeps the bot's memory: cue (default) or agent (for agents with a memory of their own).",
  },
} as const;

const runStatuses = {
  type: "array",
  items: { type: "string", enum: ["failed", "interrupted", "blocked"] },
} as const;
/** task_create's audience: required, so a caller decides whose task it is. */
const createAudience = {
  type: "string",
  enum: ["person", "agent"],
  description:
    'Required. Who does the task. person: the user does it themselves; use it whenever the user asks for a task for themselves ("for me", "my task", "I\'ll do it", "remind me to", "мне", "для меня", "я сделаю", "напомни"). It shows in the user\'s planner, and no agent starts on it by status alone. agent: an agent does the work; it shows in the agents\' table, and agents start on it by their triggers. A routine is always person. A person task\'s status is To Do (open) or Done; to defer one, leave it unscheduled or set notBefore.',
} as const;
const updateAudience = {
  type: "string",
  enum: ["person", "agent"],
  description:
    "Who does the task. person: the user's own work, shown in their planner; no agent starts on it by status alone, only an agent whose every start tag the task carries. agent: shown in the agents' table; agents start on it by their triggers. agent hands the user's task to agents; person takes it back for the user and reopens it as To Do unless it is Done. A person task's status is To Do or Done.",
} as const;
const kind = {
  type: "string",
  enum: ["task", "routine"],
  description:
    "routine: something the user plans again and again (a habit, a weekly chore), listed apart and counted per week. Always a person task; it never starts an agent. Default task.",
} as const;
const scheduleDate = {
  type: "string",
  pattern: "^\\d{4}-\\d{2}-\\d{2}$",
  description: "A day in the user's time zone, YYYY-MM-DD.",
} as const;
const scheduleTime = {
  type: "string",
  pattern: "^([01]\\d|2[0-3]):[0-5]\\d$",
  description: "Wall-clock start time, HH:MM.",
} as const;
const scheduleDuration = { type: "integer", minimum: 1, maximum: 1440 } as const;
const entryIds = { type: "array", items: id, minItems: 1, maxItems: 500 } as const;
const placement = {
  ...object({ at: { type: "string", enum: ["top", "bottom"] }, before: id, after: id }),
  description:
    "Where the entries go on the date: exactly one of at (top or bottom), before or after an entry id on that date. Without it, an entry with a startTime goes before the first later one, others go last.",
} as const;
const dateTime = {
  type: ["string", "null"],
  description: "ISO 8601 date-time with offset, e.g. 2026-10-02T09:00:00Z. null clears it.",
} as const;

const verboseTask = {
  type: "boolean",
  description: "true: reply with the whole task, as task_get returns it.",
} as const;
const verboseAgent = {
  type: "boolean",
  description: "true: reply with the whole agent, instructions included, as agent_get returns it.",
} as const;
/** What the short reply of task_update and task_create holds, for their descriptions. */
const SHORT_TASK_REPLY =
  "the task's id, title, status, audience, kind, tags, notBefore and updatedAt, and for description and output only their length (and output's first line)";

/** One task of task_create; required unless the call passes a tasks list. */
const taskCreateFields = {
  id,
  title: id,
  description: { type: "string" },
  output: { type: ["string", "null"] },
  status: id,
  priority: { type: ["string", "null"] },
  createdBy: id,
  assigneeAgentRunId: { type: ["string", "null"] },
  sourceThreadId: {
    type: ["string", "null"],
    description:
      "Called from a thread, that thread is the source and a thread id here is ignored. null: no report back.",
  },
  sourceRunId: { type: ["string", "null"] },
  metadata: {},
  tags,
  notBefore: dateTime,
  audience: createAudience,
  kind,
} as const;

/** Server trigger semantics returned by task_context; not user-editable guidance. */
export const TASK_TRIGGER_RULES = [
  "An enabled agent (a task agent; users see it as a worker) starts on a task that is not archived when the task's status is in its startStatuses (empty means any), the task has all of its startTags, and the task's notBefore, if set, has passed.",
  "Setting a matching status or adding a matching tag starts the agent immediately. Park work in a status no agent starts on (for example Backlog), or set notBefore to delay it.",
  "An agent runs again on the same task only after the task's title, description, status, tags, notBefore, project, audience or archive state really changed after its previous run there ended, or after the agent itself was edited. Output, assignment, metadata and priority changes never restart agents. To retry, move the task to a status the agent starts on, or, when it is already in one, set notBefore (now or later).",
  "Several agents may run on one task at once. Such an agent should finish by removing its own trigger tag or moving the status; otherwise a later change starts it again.",
  "A started run keeps running while the task's status and tags change. It ends when it reports its task_agent_result, sets assigneeAgentRunId away from itself, is stopped with agent_run_stop, when the task is archived or deleted, or when the agent is disabled or deleted.",
  "An agent with startRunStatuses (failed, interrupted, blocked) does not start on task state alone. It starts once for each run of another agent on a matching task that ended with one of those statuses and is still that agent's latest run there. Runs started this way never trigger such agents. Use it for an agent that decides what happens after a failure.",
  "agent_run_message sends a message to any run's thread, regardless of triggers and notBefore: an active run receives it as its next turn; an ended run continues in its thread as a new run (continuesRunId) that ends like any run. It fails while the task is archived, the agent is disabled, or the agent has another active run on the task.",
  "A task is for agents or for a person (audience). Person tasks and routines are the user's own work, shown in their planner; agent tasks are shown in the agents' table. An agent never starts on a person task by status alone. An agent starts on a person task only when the task has every one of the agent's start tags, or after its audience is set to agent.",
  "Archiving is separate from status: no status archives a task. An archived task keeps its status, is hidden by default, never starts agents, and its active runs end. Unarchiving it is a trigger change, so a matching agent can start again.",
  "failed means the server saw the run break (provider error, missing thread, no result). blocked means the agent itself reported it cannot continue: a task_agent_result with blocked:true, or a final task_update that releases the task with status Blocked. An agent starts for a blocked run only if its runtime and interaction modes are no broader than that run's. interrupted means the app restarted during the run, so after a restart it fires for every run that was active at once. Stopped runs (agent_run_stop, a person stopping the session or interrupting the turn) never trigger agents.",
] as const;

/**
 * One line in task_context about the user's planner. Server-owned: the
 * promptGuidance texts are the user's and are stored whole, so a new default
 * line would not reach anyone who edited them.
 */
export const PROMPT_GUIDANCE_SCHEDULING =
  "The user's planner (task_schedule_* tools) is theirs: schedule tasks on the user's days, or move or delete their entries, only when the user asked for it or the task says so.";

const automationTemplate = object(
  {
    title: id,
    description: { type: "string" },
    status: id,
    priority: { type: ["string", "null"] },
    tags,
  },
  ["title"],
);

const instructionField = {
  type: "string",
  enum: ["allChats", "taskCreation", "agentCreation", "automationCreation", "taskExecution"],
} as const;

/** One line in task_context pointing at the instructions tools. */
export const PROMPT_GUIDANCE_EDITING =
  "promptGuidance is the user's task instructions (Settings → Instructions): each global text, followed by the resolved project's addition under a `Project \"<title>\":` heading. Read them, and allChats, the instructions every chat gets, with instructions_get (projectId for a project's additions), see changes with instructions_history, and edit or undo them with instructions_update and instructions_revert only when the user explicitly asks. triggerRules are server behavior and cannot be edited.";

/** Optional on every instructions tool: without it they act on the global texts. */
const instructionsProjectId = {
  ...id,
  description:
    "Act on this project's additions to the four task fields instead of the global texts. A project has no allChats.",
} as const;

const INSTRUCTIONS_WRITE_ACCESS =
  "Task-agent run threads, also after the run ended, are refused unless the run's agent lists this tool in its tools. This guards against accidental or injected writes by unattended agents; it is not a security boundary.";

export const TASK_TOOL_SPECS: ReadonlyArray<TaskToolSpec> = [
  {
    type: "function",
    mutation: "read",
    name: "task_context",
    description:
      'Resolve the task project and model, and return what creating tasks needs: the user\'s taskCreation guidance, triggerRules, and agents: the project\'s enabled agents with their start statuses and tags and their queues (tasks with all of an agent\'s startTags, counted per start status and In Progress, with the In Progress ids; active names the tasks the agent\'s runs hold now, in any status). include adds more that creating tasks does not need: "agentCreation" (with taskExecution, which every run gets) and "providers" (the providers ready to use now, with their models, where OpenCode\'s Big Pickle is listed but not recommended, and providersNotSetUp: configured providers that cannot be used yet, with the reason) before agent_create or agent_update, or before naming models to the user; "automationCreation" before automation_create; "projects" (every project) to pick another project. Projects are also listed when the project cannot be resolved.',
    inputSchema: object({
      projectId: id,
      workspaceRoot: id,
      modelSelection,
      modelAlias: id,
      include: {
        type: "array",
        items: {
          type: "string",
          enum: ["projects", "providers", "agentCreation", "automationCreation"],
        },
      },
    }),
  },
  {
    type: "function",
    mutation: "read",
    name: "task_get",
    description: "Load one task by id.",
    inputSchema: object({ id }, ["id"]),
  },
  {
    type: "function",
    mutation: "read",
    name: "task_search",
    description:
      "Search tasks in this environment's global order, from the top by default. New tasks go to the top; an agent's queue runs from the bottom, so from bottom with the agent's tag, a status and limit 1 returns its next task in that status. Project, status, and tag filters preserve relative global order. Archived tasks are left out unless archive says otherwise. By default only regular agent tasks: ask for routines with kind routine, or tasks and routines with kind all.",
    inputSchema: object({
      projectId: id,
      status: id,
      tags,
      kind: {
        type: "string",
        enum: ["task", "routine", "all"],
        description:
          "task (default): regular tasks only. routine: only routines, the user's recurring habits and chores. all: both.",
      },
      audience: {
        type: "string",
        enum: ["agent", "person", "all"],
        description:
          "agent: tasks for agents. person: the user's own tasks. all: both. Defaults to agent, or to all when kind is routine or all, since routines are person tasks.",
      },
      archive: {
        type: "string",
        enum: ["active", "archived", "all"],
        description:
          "active (default): tasks that are not archived. archived: only archived tasks. all: both.",
      },
      from: {
        type: "string",
        enum: ["top", "bottom"],
        description:
          "top (default): the newest end first. bottom: the other end first, where agents' queues start.",
      },
      limit: { type: "number" },
    }),
  },
  {
    type: "function",
    mutation: "write",
    name: "task_create",
    description: `Create one task, or several in one call, in the resolved project. Call task_context first and follow its taskCreation guidance and triggerRules: a status or tag an agent starts on runs it immediately; set notBefore to delay. Every task needs an audience: person when the user asks for a task for themselves (it goes to their planner; without a resolved project, to the Inbox project), agent when an agent should do it (the agents' table). To create more than one task, pass them all as tasks (up to ${TASK_CREATE_BATCH_LIMIT}) in one call, in the order they should run, each with its own fields; projectId and workspaceRoot stay at the top level. A list is created all or nothing, and an invalid item is named by its index. New tasks go to the top of the global order and agents' queues run from the bottom, so a list runs in the order given: its first task ends up lowest. One task returns ${SHORT_TASK_REPLY}, or the whole task with verbose: true; a list returns each task's id, rank, title, status, audience, tags and notBefore. Both say where the tasks show (shownIn): check it matches what the user asked for.`,
    inputSchema: object({
      projectId: id,
      workspaceRoot: id,
      ...taskCreateFields,
      verbose: verboseTask,
      tasks: {
        type: "array",
        minItems: 1,
        maxItems: TASK_CREATE_BATCH_LIMIT,
        items: object(taskCreateFields, ["title", "description", "status", "audience"]),
      },
    }),
  },
  {
    type: "function",
    mutation: "write",
    name: "task_update",
    description: `Update task fields, status, output, and tags without changing its global rank. Status, tag, notBefore and audience changes can start agents (see task_context triggerRules); setting audience to agent hands a person task to agents. Status changes are recorded in the task's history. This tool does not archive: no status archives a task, and archiving goes through task_archive and task_unarchive. Replies with a short confirmation, not the task: ${SHORT_TASK_REPLY}, changed (the fields this call changed, including ones the server set) and the new values of the short ones among them. For the whole task, pass verbose: true or call task_get.`,
    inputSchema: object(
      {
        id,
        title: id,
        description: { type: "string" },
        output: { type: ["string", "null"] },
        status: id,
        priority: { type: ["string", "null"] },
        assigneeAgentRunId: { type: ["string", "null"] },
        metadata: {},
        tags,
        notBefore: dateTime,
        audience: updateAudience,
        verbose: verboseTask,
      },
      ["id"],
    ),
  },
  {
    type: "function",
    mutation: "write",
    name: "task_reorder",
    description:
      "Move one task in this environment's global order using semantic neighbors. Agents' queues run from the bottom, so a task moved lower runs sooner. The task and neighbors must belong to the same environment; omit afterTaskId at the top or beforeTaskId at the bottom. Replies with the task's id, title, status and new rank, or the whole task with verbose: true.",
    inputSchema: object({ id, beforeTaskId: id, afterTaskId: id, verbose: verboseTask }, ["id"]),
  },
  {
    type: "function",
    mutation: "write",
    name: "task_delete",
    description: "Delete one task.",
    inputSchema: object({ id }, ["id"]),
  },
  {
    type: "function",
    mutation: "write",
    name: "task_archive",
    description:
      "Archive tasks by id, up to 500 per call, with an optional reason. Archive only when a person asks you to; never archive on your own initiative, for example because a task looks done or stale. An archived task keeps its status, is hidden from task_search and the Tasks view by default, its active agent runs end, and no agent starts on it until it is unarchived. Returns one result per id: archived, already-archived or not-found.",
    inputSchema: object(
      { ids: { type: "array", items: id, minItems: 1, maxItems: 500 }, reason: id },
      ["ids"],
    ),
  },
  {
    type: "function",
    mutation: "write",
    name: "task_unarchive",
    description:
      "Unarchive tasks by id, up to 500 per call, with an optional reason. Unarchive only when a person asks you to. The task keeps its status and shows by default again, and an agent whose triggers match can start on it (see task_context triggerRules). A task is refused, and stays archived, when that agent would run in a broader runtime or interaction mode than this thread, or this thread has no active run; a person can unarchive it in the Tasks view. Returns one result per id: unarchived, not-archived, not-found, or refused with a reason.",
    inputSchema: object(
      { ids: { type: "array", items: id, minItems: 1, maxItems: 500 }, reason: id },
      ["ids"],
    ),
  },
  {
    type: "function",
    mutation: "read",
    name: "task_events",
    description:
      "Read a task's event history (newest first, up to 200 per call). Pass beforeEventId (the oldest event's id from a previous call) to page through older events omitted from the run prompt.",
    inputSchema: object(
      {
        taskId: id,
        kinds: { type: "array", items: id, maxItems: 20 },
        limit: { type: "integer", minimum: 1, maximum: 200 },
        beforeEventId: id,
      },
      ["taskId"],
    ),
  },
  {
    type: "function",
    mutation: "write",
    name: "task_event_append",
    description: "Append a finding, note, or review event to a task.",
    inputSchema: object({ id, taskId: id, kind: id, payload: {} }, ["taskId", "kind"]),
  },
  {
    type: "function",
    mutation: "write",
    name: "task_verify",
    description:
      "Record structured verification evidence on a task tied to the exact revision or artifact checked. Use mode 'deterministic' with named checks for routine work, 'self-check' when self-checked by the producing worker, or 'independent-review' only when reviewing another worker's run (the server refuses self-certified independent reviews and agent-forged human decisions). Use outcome 'needs-human' for human-only decisions. Edits or newer worker runs after verification mark it stale automatically.",
    inputSchema: object(
      {
        taskId: id,
        mode: {
          type: "string",
          enum: ["self-check", "deterministic", "independent-review"],
          description:
            "How the target was verified: 'deterministic' (repeatable tests/build/lint in checks), 'self-check' (same worker checked its own output), or 'independent-review' (different reviewer than the worker that produced the work).",
        },
        outcome: {
          type: "string",
          enum: ["passed", "failed", "needs-human"],
          description:
            "Verification outcome: 'passed', 'failed', or 'needs-human' when a person must make a decision.",
        },
        risk: {
          type: "string",
          enum: ["routine", "risky"],
          description:
            "Risk level of the checked work. Routine work can be satisfied by deterministic checks; risky work requires an independent review or human approval. Default routine.",
        },
        target: object(
          {
            kind: {
              type: "string",
              enum: ["git-commit", "pull-request", "artifact", "url", "task-output"],
            },
            ref: id,
            label: id,
          },
          ["kind", "ref"],
        ),
        summary: id,
        checks: {
          type: "array",
          items: object(
            {
              name: id,
              status: { type: "string", enum: ["passed", "failed", "skipped"] },
              command: id,
              detail: id,
            },
            ["name", "status"],
          ),
        },
        subjectRunId: id,
      },
      ["taskId", "mode", "outcome", "target", "summary"],
    ),
  },
  {
    type: "function",
    mutation: "read",
    name: "task_schedule_get",
    description:
      "Read the user's planner schedule. An entry means the user plans to work on a task on a day, optionally at a start time for a duration; marking an entry open, done or skipped leaves the task's status alone, while closing a regular task moves its entries: Done makes its open entries up to today done and deletes later ones, cancelling or archiving skips them, and reopening a Done task reopens today's entry it closed. Pass from and to (at most 62 days, both included) for the entries of those days in order, with their tasks; or taskId for one task's entries by date (limit up to 500, then pass nextCursor as cursor).",
    inputSchema: object({
      from: scheduleDate,
      to: scheduleDate,
      taskId: id,
      limit: { type: "integer", minimum: 1, maximum: 500 },
      cursor: object(
        { date: scheduleDate, startTime: { type: ["string", "null"] }, position: id },
        ["date", "startTime", "position"],
      ),
    }),
  },
  {
    type: "function",
    mutation: "write",
    name: "task_schedule_add",
    description: `Plan tasks on one day of the user's planner: a new open entry per task id, in the given order. ${PROMPT_GUIDANCE_SCHEDULING}`,
    inputSchema: object(
      {
        taskIds: { type: "array", items: id, minItems: 1, maxItems: 500 },
        date: scheduleDate,
        startTime: scheduleTime,
        durationMinutes: scheduleDuration,
        placement,
      },
      ["taskIds", "date"],
    ),
  },
  {
    type: "function",
    mutation: "write",
    name: "task_schedule_update",
    description:
      "Change one schedule entry in place: its status (open, done, skipped), start time or duration. null clears a start time or duration.",
    inputSchema: object(
      {
        id,
        status: { type: "string", enum: ["open", "done", "skipped"] },
        startTime: { ...scheduleTime, type: ["string", "null"] },
        durationMinutes: { ...scheduleDuration, type: ["integer", "null"] },
      },
      ["id"],
    ),
  },
  {
    type: "function",
    mutation: "write",
    name: "task_schedule_move",
    description:
      "Move schedule entries to another day as one block in their current order, keeping their ids and status. startTime or durationMinutes, when given, replace every moved entry's; null clears them.",
    inputSchema: object(
      {
        ids: entryIds,
        date: scheduleDate,
        startTime: { ...scheduleTime, type: ["string", "null"] },
        durationMinutes: { ...scheduleDuration, type: ["integer", "null"] },
        placement,
      },
      ["ids", "date"],
    ),
  },
  {
    type: "function",
    mutation: "write",
    name: "task_schedule_delete",
    description:
      "Delete schedule entries from the user's planner. The tasks stay; returns the deleted entries.",
    inputSchema: object({ ids: entryIds }, ["ids"]),
  },
  {
    type: "function",
    mutation: "read",
    name: "agent_get",
    description:
      "Load one task-agent definition. An archived agent loads only with includeArchived: true; read one only when the user asks about it.",
    inputSchema: object({ id, includeArchived: { type: "boolean" } }, ["id"]),
  },
  {
    type: "function",
    mutation: "read",
    name: "agent_search",
    description:
      "Search task-agent definitions. Archived agents, which the user keeps only to look back at past work, are left out unless includeArchived is true; pass it only when the user asks about them.",
    inputSchema: object({
      projectId: { type: ["string", "null"] },
      enabled: { type: "boolean" },
      includeArchived: { type: "boolean" },
      limit: { type: "number" },
    }),
  },
  {
    type: "function",
    mutation: "write",
    name: "agent_create",
    description:
      'Create a task-agent definition (users see task agents as workers). A worker has no chat of its own: it starts on tasks by its start statuses and tags, and is listed under Workers. When the user asks for a bot, use bot_create instead. Call task_context with include ["agentCreation", "providers"] first and follow its agentCreation guidance and triggerRules. Replies with the agent without its instructions text, only their length; verbose: true returns the whole agent.',
    inputSchema: object(
      {
        id,
        projectId: { type: ["string", "null"] },
        workspaceRoot: id,
        name: id,
        enabled: { type: "boolean" },
        startStatuses: tags,
        startTags: tags,
        startRunStatuses: runStatuses,
        modelSelection,
        modelAlias: id,
        role: id,
        runtimeMode: {
          type: "string",
          enum: ["approval-required", "auto-accept-edits", "full-access"],
          description:
            "Leave it out for full-access, the default. A run in another mode waits for the user's approval of tool calls.",
        },
        interactionMode: id,
        tools: tags,
        skills: tags,
        instructions: id,
        verbose: verboseAgent,
      },
      ["name"],
    ),
  },
  {
    type: "function",
    mutation: "write",
    name: "agent_update",
    description:
      'Update a task-agent definition. To change its model or instructions, call task_context with include ["agentCreation", "providers"] first. Replies with the agent without its instructions text (only their length when they changed) and changed, the fields this call changed; verbose: true returns the whole agent.',
    inputSchema: object(
      {
        id,
        projectId: { type: ["string", "null"] },
        workspaceRoot: id,
        name: id,
        enabled: { type: "boolean" },
        startStatuses: tags,
        startTags: tags,
        startRunStatuses: runStatuses,
        modelSelection,
        modelAlias: id,
        role: id,
        runtimeMode: {
          type: "string",
          enum: ["approval-required", "auto-accept-edits", "full-access"],
        },
        interactionMode: id,
        tools: tags,
        skills: tags,
        instructions: id,
        archived: {
          type: "boolean",
          description:
            "true archives the agent: it never starts runs and leaves agent lists, and keeps its enabled state, runs and tasks. false unarchives it in that state; an enabled agent then starts on its matching tasks. Only when the user asks.",
        },
        verbose: verboseAgent,
      },
      ["id"],
    ),
  },
  {
    type: "function",
    mutation: "write",
    name: "agent_delete",
    description: "Delete one task-agent definition.",
    inputSchema: object({ id }, ["id"]),
  },
  {
    type: "function",
    mutation: "write",
    name: "bot_create",
    description: `Create a bot, as the user does with + next to Bots: a personal assistant with one permanent chat, its own memory, and a place under Bots in the sidebar. It also takes background tasks tagged bot:<id>. Use it when the user asks for a bot; for an agent that only picks up tasks by tag and status, use agent_create. Call task_context with include ["providers"] first and pass a model the bot suits. The instructions say what the bot does and how. Returns the bot with its id and chat (threadId). ${INSTRUCTIONS_WRITE_ACCESS}`,
    inputSchema: object({ id, name: id, instructions: id, ...botFields }, ["name", "instructions"]),
  },
  {
    type: "function",
    mutation: "write",
    name: "bot_update",
    description: `Change a bot's settings, as its settings page does. Fields left out stay as they are. A change of working project or provider waits until the bot is idle. ${INSTRUCTIONS_WRITE_ACCESS}`,
    inputSchema: object({ id, name: id, instructions: id, ...botFields }, ["id"]),
  },
  {
    type: "function",
    mutation: "read",
    name: "agent_run_get",
    description: "Load one task-agent run.",
    inputSchema: object({ id }, ["id"]),
  },
  {
    type: "function",
    mutation: "read",
    name: "agent_run_search",
    description: "Search task-agent runs.",
    inputSchema: object({ taskId: id, agentId: id, status: id, limit: { type: "number" } }),
  },
  {
    type: "function",
    mutation: "read",
    name: "agent_run_transcript",
    description:
      "Read what a task-agent run did: run status, failure reason, and the latest thread messages and activities in chronological order. Pass runId or threadId.",
    inputSchema: object({
      runId: id,
      threadId: id,
      tail: { type: "number" },
      includeActivities: { type: "boolean" },
      maxChars: { type: "number" },
    }),
  },
  {
    type: "function",
    mutation: "write",
    name: "agent_run_stop",
    description:
      "Stop an active task-agent run. It ends as stopped and does not restart until the task's status, tags, notBefore, title or description change.",
    inputSchema: object({ id }, ["id"]),
  },
  {
    type: "function",
    mutation: "write",
    name: "agent_run_message",
    description:
      "Send a message to a task-agent run's thread. An active run receives it as its next turn (queued or steered by the provider). An ended run of any status continues in the same thread, with its context, as a new run whose continuesRunId is the messaged run. Triggers and notBefore do not apply. Fails while the task is archived, the agent is disabled, or the agent already has another active run on the task (message that one instead).",
    inputSchema: object({ runId: id, text: id }, ["runId", "text"]),
  },
  {
    type: "function",
    mutation: "read",
    name: "automation_get",
    description: "Load one scheduled automation.",
    inputSchema: object({ id }, ["id"]),
  },
  {
    type: "function",
    mutation: "read",
    name: "automation_search",
    description: "Search scheduled automations.",
    inputSchema: object({
      projectId: id,
      status: { type: "string", enum: ["draft", "enabled", "disabled"] },
      limit: { type: "number" },
    }),
  },
  {
    type: "function",
    mutation: "write",
    name: "automation_create",
    description:
      'Propose a scheduled automation that creates a task on a cron schedule. Call task_context with include ["automationCreation"] first and follow its automationCreation guidance. The automation is saved as an inert draft and only a person can activate it.',
    inputSchema: object(
      {
        projectId: id,
        workspaceRoot: id,
        name: id,
        cron: id,
        timezone: id,
        template: automationTemplate,
        catchUpPolicy: { type: "string", enum: ["skip", "fire-once"] },
        skipIfOpen: { type: "boolean" },
      },
      ["name", "cron", "template"],
    ),
  },
  {
    type: "function",
    mutation: "write",
    name: "automation_update",
    description:
      "Update a draft automation. Automations a person has already reviewed are read-only from tools.",
    inputSchema: object(
      {
        id,
        name: id,
        cron: id,
        timezone: id,
        template: automationTemplate,
        catchUpPolicy: { type: "string", enum: ["skip", "fire-once"] },
        skipIfOpen: { type: "boolean" },
      },
      ["id"],
    ),
  },
  {
    type: "function",
    mutation: "write",
    name: "automation_delete",
    description:
      "Delete a draft automation. Automations a person has already reviewed are read-only from tools.",
    inputSchema: object({ id }, ["id"]),
  },
  {
    type: "function",
    mutation: "read",
    name: "instructions_get",
    description:
      "Read the user's shared instructions (Settings → Instructions): allChats, which is part of the prompt of every chat and every task-agent run; taskCreation, agentCreation and automationCreation, which task_context returns as promptGuidance (the latter two on request); and taskExecution, which is part of every task-agent run's prompt. Returns each field's text and length, the current revision to pass to instructions_update, and the triggerRules, which are server behavior and not editable. With projectId: that project's additions to the four task fields, which are added after the global texts for tasks in that project (empty until written), their own revision, and the global texts for context.",
    inputSchema: object({ projectId: instructionsProjectId }),
  },
  {
    type: "function",
    mutation: "write",
    name: "instructions_update",
    description: `Call only when the user explicitly asks in this conversation to save, change or remove an instruction or rule, or says yes after you asked; never on your own initiative, and never to record a preference the user stated only for the current work: follow that now instead. Replace the whole text of one shared instructions field. Call instructions_get first and pass its revision as expectedRevision; if the instructions changed since, the write is refused: read again and redo the edit on the current text. Integrate the user's request into the right field: keep the existing text, add or change only what was asked, keep it concise, and do not rewrite unrelated parts. allChats is in every chat and every task-agent run, and taskExecution in every run: keep both short, put task-only rules in the task fields, and tell the user when one grows large. When the rule concerns one project ("in this project…", or it names a project), write it to that project with its projectId (from task_context; include ["projects"] for another project) and the revision from instructions_get with the same projectId: it is added after the global text for that project's tasks only. Otherwise edit the global fields without projectId. Rules for one specific agent belong in that agent's instructions (agent_update); rules about a repository's code belong in its AGENTS.md. reason says why, in a few words. After writing, tell the user in one or two lines what was added or changed and in which field; instructions_revert undoes it. ${INSTRUCTIONS_WRITE_ACCESS}`,
    inputSchema: object(
      {
        projectId: instructionsProjectId,
        field: instructionField,
        text: { type: "string" },
        reason: id,
        expectedRevision: { type: "integer", minimum: 0 },
      },
      ["field", "text", "reason", "expectedRevision"],
    ),
  },
  {
    type: "function",
    mutation: "read",
    name: "instructions_history",
    description:
      "List recent changes to the shared instructions, including allChats, newest first: change id, field, previous and new text, reason, source (the settings page, or the thread and task-agent run that made it) and time. Pass a change id to instructions_revert to undo it. Without projectId the global changes, with it that project's.",
    inputSchema: object({
      projectId: instructionsProjectId,
      field: instructionField,
      limit: { type: "integer", minimum: 1, maximum: 100 },
    }),
  },
  {
    type: "function",
    mutation: "write",
    name: "instructions_revert",
    description: `Call only when the user explicitly asks in this conversation, or to undo a change the user rejects; never on your own initiative. Undo one shared instructions change: restore the field's text from before it. The restore is recorded as a new change; history is never deleted. Refused when the field changed after that change: revert the later changes first, newest first, or use instructions_update. Tell the user in one line what was restored and in which field. Pass the projectId of a project's change, as in instructions_history. ${INSTRUCTIONS_WRITE_ACCESS}`,
    inputSchema: object({ projectId: instructionsProjectId, changeId: id, reason: id }, [
      "changeId",
    ]),
  },
  {
    type: "function",
    mutation: "read",
    name: "instruction_updates_get",
    description:
      "Read the instruction updates: changes a new version of Cue made to its default instructions, task statuses and workflow, which this install applies or keeps (Settings → Instructions). Returns the mode (ask, or auto: applies an update by itself only when it changes no text the user edited), the install's workflowVersion, the saved statusGroupOrder and statusGroupOpen of the Tasks list, and each update's id, title, state (pending, dismissed: still pending with its notification hidden, applied, kept), editedFields (global instructions the user edited that it would change), mentions (the user's own texts that name a status it renames) and waitsFor (a pending earlier update whose text it builds on: apply that one first). With id: also that update's brief, with both versions of every text and the steps to apply it.",
    inputSchema: object({ id }),
  },
  {
    type: "function",
    mutation: "write",
    name: "instruction_update_decide",
    description: `Close an instruction update once the user decided: applied (they took it, as shipped or adapted to them, after you made the agreed changes) or kept (they keep their setup and nothing more changes). pending reopens it. Call only after the user agreed in this conversation; this records the decision, it changes no instructions, statuses or tasks itself. ${INSTRUCTIONS_WRITE_ACCESS}`,
    inputSchema: object({ id, state: { type: "string", enum: ["applied", "kept", "pending"] } }, [
      "id",
      "state",
    ]),
  },
  {
    type: "function",
    mutation: "write",
    name: "task_status_rename",
    description: `Rename one task status on many tasks in one call: every task in this environment whose status is from (any letter case), or only those in projectId, with all of tags, or among ids (up to ${TASK_STATUS_RENAME_IDS_LIMIT}). Archived tasks count too. A rename relabels what a status means: it keeps each task's place and trigger time and starts no agent. Person tasks only take To Do and Done and are skipped. automationTemplates: true also renames it in automations' task templates (in projectId when given). Call only when the user agreed to the rename in this conversation. Returns the renamed task ids: task_status_rename back with those ids undoes it. ${INSTRUCTIONS_WRITE_ACCESS}`,
    inputSchema: object(
      {
        from: id,
        to: id,
        ids: { type: "array", items: id, maxItems: TASK_STATUS_RENAME_IDS_LIMIT },
        projectId: id,
        tags,
        automationTemplates: { type: "boolean" },
      },
      ["from", "to"],
    ),
  },
  {
    type: "function",
    mutation: "write",
    name: "task_list_settings_update",
    description: `Change how the Tasks list shows for this install, on every device: groupByStatus, statusGroupOrder (status group keys, lower case, in order; an empty list follows the workflow's default order) and statusGroupOpen (status key to open or collapsed, merged into the saved keys). instruction_updates_get shows the saved values. Call only when the user asked or agreed. Returns the previous and new values, so a change can be put back. ${INSTRUCTIONS_WRITE_ACCESS}`,
    inputSchema: object({
      groupByStatus: { type: "boolean" },
      statusGroupOrder: { type: "array", items: id, maxItems: 200 },
      statusGroupOpen: { type: "object", additionalProperties: { type: "boolean" } },
    }),
  },
  {
    type: "function",
    mutation: "write",
    name: "task_workflow_version_set",
    description: `Switch this install's built-in task workflow. 1: Idea, Backlog, To Do, In Progress, In Review, Needs Input, Needs Review, Blocked, Done, Cancelled. 2: Idea, Queued, To Do, In Progress, In Review, Needs You, Blocked, Failed, To Verify, Done, Cancelled, and a task whose worker run crashes moves to Failed. It changes no task, status or instruction text by itself: it picks the statuses the app offers, the default group order, the texts Restore default uses and the Failed behavior. Call it last when applying an instruction update, and only after the user agreed. Returns the previous version, so it can be switched back. ${INSTRUCTIONS_WRITE_ACCESS}`,
    inputSchema: object({ version: { type: "integer", minimum: 1, maximum: 2 } }, ["version"]),
  },
];
