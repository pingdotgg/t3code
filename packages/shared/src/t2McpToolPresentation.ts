export type T2McpToolLogo = "t2-code";

export interface T2McpToolPresentation {
  readonly displayName: string;
  readonly logo: T2McpToolLogo;
}

export type T2McpToolSummaryAction =
  | "capabilities"
  | "delegate"
  | "task-status"
  | "task-cancel"
  | "schedule-run"
  | "schedule-create"
  | "schedule-list"
  | "schedule-update"
  | "schedule-delete"
  | "thread-create"
  | "thread-list"
  | "thread-read"
  | "thread-send"
  | "thread-wait"
  | "thread-interrupt"
  | "workflow-stop"
  | "background-wait"
  | "thread-configuration"
  | "thread-configure"
  | "thread-fork"
  | "thread-merge"
  | "thread-search"
  | "thread-transfers"
  | "thread-organize"
  | "thread-update"
  | "queue-list"
  | "queue-read"
  | "queue-edit"
  | "queue-cancel"
  | "queue-reorder"
  | "queue-steer"
  | "question-list"
  | "question-read"
  | "question-respond"
  | "secret-request"
  | "worktree-handoff"
  | "worktree-list"
  | "worktree-status"
  | "project-list"
  | "project-read"
  | "project-create"
  | "project-update"
  | "project-delete"
  | "project-clone"
  | "environment-read"
  | "environment-links"
  | "environment-link"
  | "environment-unlink"
  | "environment-update"
  | "theme-read"
  | "theme-set"
  | "widget-set"
  | "widget-list"
  | "widget-delete"
  | "mcp-server-list"
  | "mcp-server-update"
  | "mcp-server-remove"
  | "attachment-prepare"
  | "attachment-discard"
  | "attachment-send"
  | "link-pr"
  | "unlink-pr"
  | "list-prs"
  | "watch-pr"
  | "unwatch-pr"
  | "write-pr-guides"
  | "read-pr-guide"
  | "list-issues"
  | "read-issue"
  | "create-issue"
  | "comment-issue"
  | "set-issue-state"
  | "link-issue"
  | "unlink-issue"
  | "list-thread-issues"
  | "read-pr"
  | "list-repo-prs"
  | "search-repo-prs"
  | "create-pr"
  | "update-pr"
  | "respond-pr"
  | "merge-pr"
  | "review-pr"
  | "ci-logs"
  | "ci-rerun"
  | "browser"
  | "device"
  | "html-preview"
  | "html-render"
  | "send-to-user"
  | "feedback"
  | "tool-search";

export interface T2McpToolDefinition {
  readonly displayName: string;
  readonly labels: readonly [action: string, running: string, completed: string, detail: string];
  readonly icon: "t2-code" | "browser" | "device" | "pull-request";
  readonly summaryAction: T2McpToolSummaryAction;
}

function tool(
  labels: T2McpToolDefinition["labels"],
  summaryAction: T2McpToolSummaryAction,
  icon: T2McpToolDefinition["icon"] = "t2-code",
  displayName = `${labels[0]} ${labels[3]}`,
): T2McpToolDefinition {
  return { displayName, labels, icon, summaryAction };
}

// Codex registers "t2-code-direct" for T2 tools kept out of Code Mode.
const T2_MCP_SERVER_ALIASES = new Set([
  "t2-code",
  "t2_code",
  "t2code",
  "t2-code-direct",
  "t2_code_direct",
]);

// `server: null` removes the server, so that call reads as a removal.
const MCP_SERVER_REMOVE = tool(
  ["Remove", "Removing", "Removed", "an MCP server"],
  "mcp-server-remove",
);

const PULL_REQUEST_SEARCH = tool(
  ["Search", "Searching", "Searched", "pull requests"],
  "search-repo-prs",
  "pull-request",
);

const T2_MCP_TOOL_DEFINITIONS = {
  link_pull_request: tool(
    ["Link", "Linking", "Linked", "a pull request"],
    "link-pr",
    "pull-request",
  ),
  link_pull_requests: tool(
    ["Link", "Linking", "Linked", "pull requests"],
    "link-pr",
    "pull-request",
  ),
  unlink_pull_request: tool(
    ["Unlink", "Unlinking", "Unlinked", "a pull request"],
    "unlink-pr",
    "pull-request",
  ),
  unlink_pull_requests: tool(
    ["Unlink", "Unlinking", "Unlinked", "pull requests by state"],
    "unlink-pr",
    "pull-request",
  ),
  list_thread_pull_requests: tool(
    ["Check", "Checking", "Checked", "linked pull requests"],
    "list-prs",
    "pull-request",
  ),
  watch_pull_request: tool(
    ["Watch", "Watching", "Watching", "a pull request"],
    "watch-pr",
    "pull-request",
  ),
  unwatch_pull_request: tool(
    ["Stop watching", "Unwatching", "Stopped watching", "a pull request"],
    "unwatch-pr",
    "pull-request",
  ),
  write_pull_request_guides: tool(
    ["Write", "Writing", "Started writing", "review guides"],
    "write-pr-guides",
    "pull-request",
  ),
  read_pull_request_guide: tool(
    ["Read", "Reading", "Read", "a review guide"],
    "read-pr-guide",
    "pull-request",
  ),
  list_issues: tool(["List", "Listing", "Listed", "issues"], "list-issues"),
  read_issue: tool(["Read", "Reading", "Read", "an issue"], "read-issue"),
  create_issue: tool(["File", "Filing", "Filed", "an issue"], "create-issue"),
  comment_on_issue: tool(
    ["Comment on", "Commenting on", "Commented on", "an issue"],
    "comment-issue",
  ),
  set_issue_state: tool(["Change", "Changing", "Changed", "an issue's state"], "set-issue-state"),
  link_issue: tool(["Link", "Linking", "Linked", "an issue"], "link-issue"),
  unlink_issue: tool(["Unlink", "Unlinking", "Unlinked", "an issue"], "unlink-issue"),
  list_thread_issues: tool(["Check", "Checking", "Checked", "linked issues"], "list-thread-issues"),
  pull_request_read: tool(["Read", "Reading", "Read", "a pull request"], "read-pr", "pull-request"),
  pull_request_list: tool(
    ["List", "Listing", "Listed", "pull requests"],
    "list-repo-prs",
    "pull-request",
  ),
  pull_request_create: tool(
    ["Open", "Opening", "Opened", "a pull request"],
    "create-pr",
    "pull-request",
  ),
  pull_request_update: tool(
    ["Update", "Updating", "Updated", "a pull request"],
    "update-pr",
    "pull-request",
  ),
  pull_request_respond: tool(
    ["Respond", "Responding", "Responded", "on a pull request"],
    "respond-pr",
    "pull-request",
  ),
  pull_request_review: tool(
    ["Review", "Reviewing", "Reviewed", "a pull request"],
    "review-pr",
    "pull-request",
  ),
  ci_logs: tool(["Read", "Reading", "Read", "CI logs"], "ci-logs", "pull-request"),
  ci_rerun: tool(["Re-run", "Re-running", "Re-ran", "CI"], "ci-rerun", "pull-request"),
  pull_request_merge: tool(
    ["Merge", "Merging", "Merged", "a pull request"],
    "merge-pr",
    "pull-request",
  ),
  orchestrator_capabilities: tool(
    ["Get", "Getting", "Got", "orchestration capabilities"],
    "capabilities",
  ),
  delegate_task: tool(["Delegate", "Delegating", "Delegated", "a child task"], "delegate"),
  task_status: tool(["Get", "Getting", "Got", "delegated task status"], "task-status"),
  task_cancel: tool(
    ["Cancel", "Canceling", "Requested cancellation of", "a delegated task"],
    "task-cancel",
  ),
  schedule_task: tool(["Schedule", "Scheduling", "Scheduled", "a task"], "schedule-create"),
  list_scheduled_tasks: tool(["List", "Listing", "Listed", "scheduled tasks"], "schedule-list"),
  update_scheduled_task: tool(
    ["Update", "Updating", "Updated", "a scheduled task"],
    "schedule-update",
  ),
  delete_scheduled_task: tool(
    ["Delete", "Deleting", "Requested deletion of", "a scheduled task"],
    "schedule-delete",
  ),
  request_secret: tool(["Ask for", "Asking for", "Asked for", "a secret"], "secret-request"),
  create_threads: tool(["Create", "Creating", "Created", "T2 threads"], "thread-create"),
  t2_thread_start: tool(["Start", "Starting", "Started", "a T2 thread"], "thread-create"),
  t2_thread_list: tool(["List", "Listing", "Listed", "T2 threads"], "thread-list"),
  t2_thread_read: tool(["Read", "Reading", "Read", "a T2 thread"], "thread-read"),
  t2_thread_send: tool(["Send", "Sending", "Sent", "to a T2 thread"], "thread-send"),
  t2_thread_wait: tool(["Wait", "Waiting", "Waited", "for a T2 thread"], "thread-wait"),
  t2_workflow_stop: tool(
    ["Stop", "Stopping", "Requested a stop for", "a workflow"],
    "workflow-stop",
  ),
  t2_background_wait: tool(
    ["Update", "Updating", "Updated", "background waits"],
    "background-wait",
  ),
  t2_thread_interrupt: tool(
    ["Interrupt", "Interrupting", "Requested an interrupt of", "a T2 thread"],
    "thread-interrupt",
  ),
  t2_thread_force_stop: tool(
    ["Interrupt", "Interrupting", "Requested an interrupt of", "a T2 thread"],
    "thread-interrupt",
  ),
  t2_worktree_handoff: tool(
    ["Hand off", "Handing off", "Handed off", "thread to a git worktree"],
    "worktree-handoff",
  ),
  t2_worktree_status: tool(["Get", "Getting", "Got", "thread worktree status"], "worktree-status"),
  preview_status: tool(["Get", "Getting", "Got", "preview browser status"], "browser", "browser"),
  preview_open: tool(
    ["Open", "Opening", "Opened", "a page in the preview browser"],
    "browser",
    "browser",
  ),
  preview_navigate: tool(
    ["Navigate", "Navigating", "Navigated", "the preview browser"],
    "browser",
    "browser",
  ),
  preview_dialog: tool(
    ["Respond", "Responding", "Responded", "to a preview browser dialog"],
    "browser",
    "browser",
  ),
  preview_snapshot: tool(
    ["Take a snapshot of", "Taking a snapshot of", "Took a snapshot of", "the preview page"],
    "browser",
    "browser",
    "Snapshot the preview page",
  ),
  preview_act: tool(["Use", "Using", "Used", "the preview browser"], "browser", "browser"),
  preview_click: tool(
    ["Click", "Clicking", "Clicked", "in the preview browser"],
    "browser",
    "browser",
  ),
  preview_press: tool(
    ["Press", "Pressing", "Pressed", "a key in the preview browser"],
    "browser",
    "browser",
  ),
  preview_type: tool(["Type", "Typing", "Typed", "in the preview browser"], "browser", "browser"),
  preview_hover: tool(
    ["Hover", "Hovering", "Hovered", "in the preview browser"],
    "browser",
    "browser",
  ),
  preview_select: tool(
    ["Choose", "Choosing", "Chose", "an option in the preview browser"],
    "browser",
    "browser",
  ),
  preview_drag: tool(
    ["Drag", "Dragging", "Dragged", "in the preview browser"],
    "browser",
    "browser",
  ),
  preview_upload: tool(
    ["Upload", "Uploading", "Uploaded", "files to the preview browser"],
    "browser",
    "browser",
  ),
  preview_scroll: tool(
    ["Scroll", "Scrolling", "Scrolled", "the preview browser"],
    "browser",
    "browser",
  ),
  preview_resize: tool(
    ["Resize", "Resizing", "Resized", "the preview browser"],
    "browser",
    "browser",
  ),
  preview_evaluate: tool(
    ["Evaluate", "Evaluating", "Evaluated", "script in the preview browser"],
    "browser",
    "browser",
  ),
  preview_wait_for: tool(
    ["Wait", "Waiting", "Waited", "for the preview page"],
    "browser",
    "browser",
  ),
  preview_set_appearance: tool(
    ["Set", "Setting", "Set", "preview browser appearance"],
    "browser",
    "browser",
  ),
  preview_recording_start: tool(
    ["Start", "Starting", "Started", "recording the preview browser"],
    "browser",
    "browser",
  ),
  preview_recording_stop: tool(
    ["Stop", "Stopping", "Stopped", "recording the preview browser"],
    "browser",
    "browser",
  ),
  device_list: tool(["List", "Listing", "Listed", "simulators and emulators"], "device", "device"),
  device_open: tool(
    ["Open", "Opening", "Opened", "a device in the Device panel"],
    "device",
    "device",
  ),
  device_screenshot: tool(
    ["Take a screenshot of", "Taking a screenshot of", "Took a screenshot of", "the device"],
    "device",
    "device",
  ),
  device_close: tool(["Close", "Closing", "Closed", "a device"], "device", "device"),
  run_scheduled_task_now: tool(
    ["Run", "Running", "Requested a run of", "a scheduled task"],
    "schedule-run",
  ),
  t2_queue: tool(["Manage", "Managing", "Managed", "queued messages"], "queue-edit"),
  t2_pending_request: tool(
    ["Handle", "Handling", "Handled", "pending questions"],
    "question-respond",
  ),
  t2_workflow: tool(["Use", "Using", "Used", "workflow runs"], "thread-send"),
  t2_submit_output: tool(["Submit", "Submitting", "Submitted", "the result"], "thread-send"),
  t2_queue_list: tool(["List", "Listing", "Listed", "queued messages"], "queue-list"),
  t2_queue_read: tool(["Read", "Reading", "Read", "a queued message"], "queue-read"),
  t2_queue_edit: tool(["Edit", "Editing", "Edited", "a queued message"], "queue-edit"),
  t2_queue_cancel: tool(
    ["Cancel", "Canceling", "Requested cancellation of", "a queued run"],
    "queue-cancel",
  ),
  t2_queue_reorder: tool(["Reorder", "Reordering", "Reordered", "a queued run"], "queue-reorder"),
  t2_queue_promote_to_steer: tool(
    ["Steer with", "Steering with", "Requested steering with", "a queued message"],
    "queue-steer",
  ),
  t2_pending_request_list: tool(
    ["List", "Listing", "Listed", "pending questions"],
    "question-list",
  ),
  t2_pending_request_read: tool(["Read", "Reading", "Read", "pending questions"], "question-read"),
  t2_pending_request_respond: tool(
    ["Answer", "Answering", "Answered", "pending questions"],
    "question-respond",
  ),
  request_secret: tool(["Ask for", "Asking for", "Asked for", "a secret"], "secret-request"),
  t2_thread_configuration: tool(
    ["Read", "Reading", "Read", "thread configuration"],
    "thread-configuration",
  ),
  t2_thread_configure: tool(["Use", "Using", "Used", "thread model settings"], "thread-configure"),
  t2_thread_transfer: tool(["Use", "Using", "Used", "thread transfers"], "thread-fork"),
  t2_thread_fork: tool(["Fork", "Forking", "Requested a fork of", "this thread"], "thread-fork"),
  t2_thread_merge_back: tool(
    ["Merge", "Merging", "Requested a merge of", "thread context"],
    "thread-merge",
  ),
  t2_thread_search: tool(["Search", "Searching", "Searched", "thread content"], "thread-search"),
  t2_thread_transfers: tool(["Read", "Reading", "Read", "thread transfers"], "thread-transfers"),
  t2_thread_organize: tool(["Organize", "Organizing", "Organized", "a thread"], "thread-organize"),
  t2_thread_group: tool(["Organize", "Organizing", "Organized", "a thread"], "thread-organize"),
  t2_thread_update: tool(["Update", "Updating", "Updated", "T2 thread metadata"], "thread-update"),
  t2_worktree_list: tool(["List", "Listing", "Listed", "workspace branches"], "worktree-list"),
  t2_preview_list: tool(["List", "Listing", "Listed", "preview tabs"], "browser", "browser"),
  t2_preview_close: tool(["Close", "Closing", "Closed", "a preview tab"], "browser", "browser"),
  t2_environment_read: tool(
    ["Read", "Reading", "Read", "environment preferences"],
    "environment-read",
  ),
  t2_thread_handoff: tool(
    ["Ask", "Asking", "Asked", "to move this thread to another environment"],
    "thread-update",
  ),
  t2_environment_links: tool(
    ["List", "Listing", "Listed", "linked environments"],
    "environment-links",
  ),
  t2_environment_link: tool(
    ["Ask to link", "Asking to link", "Asked to link", "an environment"],
    "environment-link",
  ),
  t2_environment_unlink: tool(
    ["Forget", "Forgetting", "Forgot", "a linked environment"],
    "environment-unlink",
  ),
  t2_environment_preferences_update: tool(
    ["Update", "Updating", "Updated", "environment preferences"],
    "environment-update",
  ),
  t2_theme_read: tool(["Read", "Reading", "Read", "themes"], "theme-read"),
  t2_theme_set: tool(["Set", "Setting", "Set", "the theme"], "theme-set"),
  t2_widget_set: tool(["Set", "Setting", "Set", "a Home Screen widget"], "widget-set"),
  t2_widget_list: tool(["List", "Listing", "Listed", "Home Screen widgets"], "widget-list"),
  t2_widget_delete: tool(
    ["Delete", "Deleting", "Deleted", "a Home Screen widget"],
    "widget-delete",
  ),
  t2_mcp_servers_read: tool(["List", "Listing", "Listed", "MCP servers"], "mcp-server-list"),
  t2_mcp_server_update: tool(
    ["Set up", "Setting up", "Set up", "an MCP server"],
    "mcp-server-update",
  ),
  t2_thread_launch: tool(["Launch", "Launching", "Launched", "a project thread"], "thread-create"),
  t2_thread_import: tool(
    ["Import", "Importing", "Imported", "a thread from another environment"],
    "thread-create",
  ),
  t2_project_list: tool(["List", "Listing", "Listed", "projects"], "project-list"),
  t2_project_read: tool(["Read", "Reading", "Read", "a project"], "project-read"),
  t2_project_create: tool(["Register", "Registering", "Registered", "a project"], "project-create"),
  t2_project_update: tool(["Update", "Updating", "Updated", "a project"], "project-update"),
  t2_project_delete: tool(["Delete", "Deleting", "Deleted", "a project"], "project-delete"),
  t2_project_clone: tool(["Clone", "Cloning", "Cloned", "a repository"], "project-clone"),
  t2_attachment_prepare_upload: tool(
    ["Prepare", "Preparing", "Prepared", "an attachment upload"],
    "attachment-prepare",
  ),
  t2_attachment_discard: tool(
    ["Discard", "Discarding", "Discarded", "a pending attachment"],
    "attachment-discard",
  ),
  t2_thread_send_attachments: tool(["Send", "Sending", "Sent", "attachments"], "attachment-send"),
  html_preview: tool(["Preview", "Previewing", "Previewed", "an HTML page"], "html-preview"),
  html_render: tool(["Render", "Rendering", "Rendered", "an HTML page"], "html-render"),
  send_to_user: tool(["Send", "Sending", "Sent", "a message"], "send-to-user"),
  t2_feedback: tool(["Write", "Writing", "Wrote", "T2 feedback"], "feedback"),
  tool_search: tool(["Search", "Searching", "Searched", "T2 tools"], "tool-search"),
} satisfies Record<string, T2McpToolDefinition>;

/** Every T2 MCP tool with row and summary copy; the server type-checks its toolkits against it. */
export type T2McpToolId = keyof typeof T2_MCP_TOOL_DEFINITIONS;

const T2_MCP_TOOLS: Readonly<Record<string, T2McpToolDefinition>> = T2_MCP_TOOL_DEFINITIONS;

/**
 * The T2 orchestration tool inventory, used to gate loose name matching on
 * both the server (ACP MCP identity recovery) and the client (logo branding).
 */
export const T2_MCP_TOOL_NAMES: ReadonlySet<string> = new Set(Object.keys(T2_MCP_TOOLS));

function normalizeT2McpToolLabel(value: string): string {
  return value.replace(/\s+(?:complete|completed)\s*$/i, "").trim();
}

// Timelines resolve every work row's tool name on each update; names repeat across updates.
// ACP titles can carry whole commands, so long labels are parsed but not kept.
const toolNameCache = new Map<string, string | null>();
const TOOL_NAME_CACHE_LIMIT = 10_000;
const TOOL_NAME_CACHE_MAX_KEY_LENGTH = 256;

function resolveT2McpToolName(value: string): string | null {
  if (value.length > TOOL_NAME_CACHE_MAX_KEY_LENGTH) return parseT2McpToolName(value);
  const cached = toolNameCache.get(value);
  if (cached !== undefined) return cached;
  const name = parseT2McpToolName(value);
  if (toolNameCache.size >= TOOL_NAME_CACHE_LIMIT) toolNameCache.clear();
  toolNameCache.set(value, name);
  return name;
}

// ACP tool prefixes vary; match loosely but require a known display-name entry.
function parseT2McpToolName(value: string): string | null {
  const label = normalizeT2McpToolLabel(value);
  const mcpMatch = /^mcp__(?<server>.+?)__(?<tool>.+)$/i.exec(label);
  if (mcpMatch?.groups) {
    const { server, tool } = mcpMatch.groups;
    return server !== undefined &&
      tool !== undefined &&
      T2_MCP_SERVER_ALIASES.has(server.toLowerCase())
      ? tool
      : null;
  }

  const namespaceMatch =
    /^(?<server>t2[-_]code[-_]direct|t2-code|t2_code|t2code)(?:[.:/]|\s*·\s*)(?<tool>.+)$/i.exec(
      label,
    );
  if (namespaceMatch?.groups) {
    return namespaceMatch.groups.tool ?? null;
  }

  const prefixed = /^(?:mcp[-_]{1,2})?t2[-_ ]?code(?:__|[-_.:/ ])(?<tool>.+)$/i.exec(label);
  const candidate = prefixed?.groups?.tool ?? label;
  if (Object.hasOwn(T2_MCP_TOOLS, candidate)) return candidate;
  // OpenCode 2 thread prefixes can contain underscores; choose the longest known tool-name suffix.
  if (!/^t2-code-/i.test(label)) return null;
  let longest: string | null = null;
  for (const toolName of Object.keys(T2_MCP_TOOLS)) {
    if (label.endsWith(`_${toolName}`) && toolName.length > (longest?.length ?? 0)) {
      longest = toolName;
    }
  }
  return longest;
}

export function isT2McpServerName(server: string): boolean {
  return T2_MCP_SERVER_ALIASES.has(server.toLowerCase());
}

/** The bare tool name (`html_render`) for any provider's spelling of it. */
export function resolveT2McpToolId(toolName: string | null | undefined): string | null {
  const name = toolName == null ? null : resolveT2McpToolName(toolName);
  return name !== null && Object.hasOwn(T2_MCP_TOOLS, name) ? name : null;
}

type SummaryInput = Readonly<Record<string, unknown>>;

const asSummaryInput = (input: unknown): SummaryInput | undefined =>
  typeof input === "object" && input !== null ? (input as SummaryInput) : undefined;

/** Action tools present each call as the single-purpose tool its action replaced. */
const ACTION_TOOLS: Readonly<Record<string, (action: string) => string | undefined>> = {
  preview_act: (action) => `preview_${action}`,
  t2_queue: (action) => `t2_queue_${action}`,
  t2_pending_request: (action) => `t2_pending_request_${action}`,
  t2_thread_transfer: (action) =>
    ({ fork: "t2_thread_fork", merge_back: "t2_thread_merge_back", status: "t2_thread_transfers" })[
      action
    ],
};

/** Pass the call's input so an action tool resolves to the labels and summary of its action. */
export function resolveT2McpToolDefinition(
  toolName: string | null | undefined,
  input?: unknown,
): T2McpToolDefinition | null {
  const name = toolName == null ? null : resolveT2McpToolName(toolName);
  if (name === null || !Object.hasOwn(T2_MCP_TOOLS, name)) return null;
  const fields = asSummaryInput(input);
  if (name === "pull_request_list") {
    const query = fields?.query ?? asSummaryInput(fields?.args)?.query;
    if (typeof query === "string" && query.trim() !== "") return PULL_REQUEST_SEARCH;
  }
  if (name === "t2_mcp_server_update" && fields?.server === null) return MCP_SERVER_REMOVE;
  if (
    name === "t2_thread_configure" &&
    fields &&
    (fields.modelSelection ?? asSummaryInput(fields.args)?.modelSelection) === undefined
  ) {
    return T2_MCP_TOOLS.t2_thread_configuration!;
  }
  if (
    name === "schedule_task" &&
    (fields?.scheduledTaskId ?? asSummaryInput(fields?.args)?.scheduledTaskId) != null
  ) {
    return T2_MCP_TOOLS.update_scheduled_task!;
  }
  const action = fields?.action;
  const actionTool = typeof action === "string" ? ACTION_TOOLS[name]?.(action) : undefined;
  return actionTool !== undefined && Object.hasOwn(T2_MCP_TOOLS, actionTool)
    ? T2_MCP_TOOLS[actionTool]!
    : T2_MCP_TOOLS[name]!;
}

export function resolveT2McpSummaryAction(
  toolName: string | null | undefined,
  input: unknown,
): T2McpToolSummaryAction | null {
  return resolveT2McpToolDefinition(toolName, input)?.summaryAction ?? null;
}

export function resolveT2McpToolPresentation(
  toolName: string | null | undefined,
  input?: unknown,
): T2McpToolPresentation | null {
  const definition = resolveT2McpToolDefinition(toolName, input);
  return definition === null ? null : { displayName: definition.displayName, logo: "t2-code" };
}
