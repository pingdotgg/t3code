export type T3McpToolLogo = "t3-code";

export interface T3McpToolPresentation {
  readonly displayName: string;
  readonly logo: T3McpToolLogo;
}

export type T3McpToolSummaryAction =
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

export interface T3McpToolDefinition {
  readonly displayName: string;
  readonly labels: readonly [action: string, running: string, completed: string, detail: string];
  readonly icon: "t3-code" | "browser" | "device" | "pull-request";
  readonly summaryAction: T3McpToolSummaryAction;
}

function tool(
  labels: T3McpToolDefinition["labels"],
  summaryAction: T3McpToolSummaryAction,
  icon: T3McpToolDefinition["icon"] = "t3-code",
  displayName = `${labels[0]} ${labels[3]}`,
): T3McpToolDefinition {
  return { displayName, labels, icon, summaryAction };
}

// Codex registers "mncode-direct" for mncode tools kept out of Code Mode.
// Legacy `t3-code*` aliases remain so historical thread turns keep rendering cleanly.
const T3_MCP_SERVER_ALIASES = new Set([
  "mncode",
  "mncode-direct",
  "mncode_direct",
  "mn-code",
  "mn_code",
  "t3-code",
  "t3_code",
  "t3code",
  "t3-code-direct",
  "t3_code_direct",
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

const T3_MCP_TOOL_DEFINITIONS = {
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
  create_threads: tool(["Create", "Creating", "Created", "mncode threads"], "thread-create"),
  mn_thread_start: tool(["Start", "Starting", "Started", "a mncode thread"], "thread-create"),
  mn_thread_list: tool(["List", "Listing", "Listed", "mncode threads"], "thread-list"),
  mn_thread_read: tool(["Read", "Reading", "Read", "a mncode thread"], "thread-read"),
  mn_thread_send: tool(["Send", "Sending", "Sent", "to a mncode thread"], "thread-send"),
  mn_thread_wait: tool(["Wait", "Waiting", "Waited", "for a mncode thread"], "thread-wait"),
  mn_workflow_stop: tool(
    ["Stop", "Stopping", "Requested a stop for", "a workflow"],
    "workflow-stop",
  ),
  mn_background_wait: tool(
    ["Update", "Updating", "Updated", "background waits"],
    "background-wait",
  ),
  mn_thread_interrupt: tool(
    ["Interrupt", "Interrupting", "Requested an interrupt of", "a mncode thread"],
    "thread-interrupt",
  ),
  mn_thread_force_stop: tool(
    ["Interrupt", "Interrupting", "Requested an interrupt of", "a mncode thread"],
    "thread-interrupt",
  ),
  mn_worktree_handoff: tool(
    ["Hand off", "Handing off", "Handed off", "thread to a git worktree"],
    "worktree-handoff",
  ),
  mn_worktree_status: tool(["Get", "Getting", "Got", "thread worktree status"], "worktree-status"),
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
  mn_queue: tool(["Manage", "Managing", "Managed", "queued messages"], "queue-edit"),
  mn_pending_request: tool(
    ["Handle", "Handling", "Handled", "pending questions"],
    "question-respond",
  ),
  mn_workflow: tool(["Use", "Using", "Used", "workflow runs"], "thread-send"),
  mn_submit_output: tool(["Submit", "Submitting", "Submitted", "the result"], "thread-send"),
  mn_queue_list: tool(["List", "Listing", "Listed", "queued messages"], "queue-list"),
  mn_queue_read: tool(["Read", "Reading", "Read", "a queued message"], "queue-read"),
  mn_queue_edit: tool(["Edit", "Editing", "Edited", "a queued message"], "queue-edit"),
  mn_queue_cancel: tool(
    ["Cancel", "Canceling", "Requested cancellation of", "a queued run"],
    "queue-cancel",
  ),
  mn_queue_reorder: tool(["Reorder", "Reordering", "Reordered", "a queued run"], "queue-reorder"),
  mn_queue_promote_to_steer: tool(
    ["Steer with", "Steering with", "Requested steering with", "a queued message"],
    "queue-steer",
  ),
  mn_pending_request_list: tool(
    ["List", "Listing", "Listed", "pending questions"],
    "question-list",
  ),
  mn_pending_request_read: tool(["Read", "Reading", "Read", "pending questions"], "question-read"),
  mn_pending_request_respond: tool(
    ["Answer", "Answering", "Answered", "pending questions"],
    "question-respond",
  ),
  mn_thread_configuration: tool(
    ["Read", "Reading", "Read", "thread configuration"],
    "thread-configuration",
  ),
  mn_thread_configure: tool(["Use", "Using", "Used", "thread model settings"], "thread-configure"),
  mn_thread_transfer: tool(["Use", "Using", "Used", "thread transfers"], "thread-fork"),
  mn_thread_fork: tool(["Fork", "Forking", "Requested a fork of", "this thread"], "thread-fork"),
  mn_thread_merge_back: tool(
    ["Merge", "Merging", "Requested a merge of", "thread context"],
    "thread-merge",
  ),
  mn_thread_search: tool(["Search", "Searching", "Searched", "thread content"], "thread-search"),
  mn_thread_transfers: tool(["Read", "Reading", "Read", "thread transfers"], "thread-transfers"),
  mn_thread_organize: tool(["Organize", "Organizing", "Organized", "a thread"], "thread-organize"),
  mn_thread_group: tool(["Organize", "Organizing", "Organized", "a thread"], "thread-organize"),
  mn_thread_update: tool(
    ["Update", "Updating", "Updated", "mncode thread metadata"],
    "thread-update",
  ),
  mn_worktree_list: tool(["List", "Listing", "Listed", "workspace branches"], "worktree-list"),
  mn_preview_list: tool(["List", "Listing", "Listed", "preview tabs"], "browser", "browser"),
  mn_preview_close: tool(["Close", "Closing", "Closed", "a preview tab"], "browser", "browser"),
  mn_environment_read: tool(
    ["Read", "Reading", "Read", "environment preferences"],
    "environment-read",
  ),
  mn_thread_handoff: tool(
    ["Ask", "Asking", "Asked", "to move this thread to another environment"],
    "thread-update",
  ),
  mn_environment_links: tool(
    ["List", "Listing", "Listed", "linked environments"],
    "environment-links",
  ),
  mn_environment_link: tool(
    ["Ask to link", "Asking to link", "Asked to link", "an environment"],
    "environment-link",
  ),
  mn_environment_unlink: tool(
    ["Forget", "Forgetting", "Forgot", "a linked environment"],
    "environment-unlink",
  ),
  mn_environment_preferences_update: tool(
    ["Update", "Updating", "Updated", "environment preferences"],
    "environment-update",
  ),
  mn_theme_read: tool(["Read", "Reading", "Read", "themes"], "theme-read"),
  mn_theme_set: tool(["Set", "Setting", "Set", "the theme"], "theme-set"),
  mn_widget_set: tool(["Set", "Setting", "Set", "a Home Screen widget"], "widget-set"),
  mn_widget_list: tool(["List", "Listing", "Listed", "Home Screen widgets"], "widget-list"),
  mn_widget_delete: tool(
    ["Delete", "Deleting", "Deleted", "a Home Screen widget"],
    "widget-delete",
  ),
  mn_mcp_servers_read: tool(["List", "Listing", "Listed", "MCP servers"], "mcp-server-list"),
  mn_mcp_server_update: tool(
    ["Set up", "Setting up", "Set up", "an MCP server"],
    "mcp-server-update",
  ),
  mn_thread_launch: tool(["Launch", "Launching", "Launched", "a project thread"], "thread-create"),
  mn_thread_import: tool(
    ["Import", "Importing", "Imported", "a thread from another environment"],
    "thread-create",
  ),
  mn_project_list: tool(["List", "Listing", "Listed", "projects"], "project-list"),
  mn_project_read: tool(["Read", "Reading", "Read", "a project"], "project-read"),
  mn_project_create: tool(["Register", "Registering", "Registered", "a project"], "project-create"),
  mn_project_update: tool(["Update", "Updating", "Updated", "a project"], "project-update"),
  mn_project_delete: tool(["Delete", "Deleting", "Deleted", "a project"], "project-delete"),
  mn_project_clone: tool(["Clone", "Cloning", "Cloned", "a repository"], "project-clone"),
  mn_attachment_prepare_upload: tool(
    ["Prepare", "Preparing", "Prepared", "an attachment upload"],
    "attachment-prepare",
  ),
  mn_attachment_discard: tool(
    ["Discard", "Discarding", "Discarded", "a pending attachment"],
    "attachment-discard",
  ),
  mn_thread_send_attachments: tool(["Send", "Sending", "Sent", "attachments"], "attachment-send"),
  html_preview: tool(["Preview", "Previewing", "Previewed", "an HTML page"], "html-preview"),
  html_render: tool(["Render", "Rendering", "Rendered", "an HTML page"], "html-render"),
  send_to_user: tool(["Send", "Sending", "Sent", "a message"], "send-to-user"),
  mn_feedback: tool(["Write", "Writing", "Wrote", "T3 feedback"], "feedback"),
  tool_search: tool(["Search", "Searching", "Searched", "mncode tools"], "tool-search"),
  mn_tree_usage: tool(["Read", "Reading", "Read", "token budget usage"], "environment-read"),
  mn_agent_profiles: tool(["List", "Listing", "Listed", "agent profiles"], "capabilities"),
  mn_attention_list: tool(["List", "Listing", "Listed", "attention items"], "thread-list"),
  mn_mcp_audit_list: tool(["List", "Listing", "Listed", "MCP audit events"], "mcp-server-list"),
  memory_find: tool(["Search", "Searching", "Searched", "memory notes"], "thread-search"),
  memory_note: tool(["Save", "Saving", "Saved", "a memory note"], "thread-update"),
  memory_retract: tool(["Retract", "Retracting", "Retracted", "a memory note"], "thread-update"),
  training_preview_dataset: tool(
    ["Preview", "Previewing", "Previewed", "training dataset"],
    "thread-read",
  ),
  training_create_dataset: tool(
    ["Create", "Creating", "Created", "training dataset"],
    "project-create",
  ),
  training_start_job: tool(["Start", "Starting", "Started", "training job"], "thread-send"),
  training_get_job: tool(["Inspect", "Inspecting", "Inspected", "training job"], "task-status"),
  training_cancel_job: tool(
    ["Cancel", "Canceling", "Requested cancellation of", "training job"],
    "task-cancel",
  ),
  training_run_eval: tool(["Run", "Running", "Ran", "training eval"], "thread-send"),
  bot_list: tool(["List", "Listing", "Listed", "bots"], "thread-list"),
  bot_design_guide: tool(["Read", "Reading", "Read", "bot design guide"], "thread-read"),
  bot_create: tool(["Create", "Creating", "Created", "a bot"], "thread-create"),
  bot_update: tool(["Update", "Updating", "Updated", "a bot"], "thread-update"),
  bot_hatch_setup: tool(
    ["Inspect", "Inspecting", "Inspected", "bot hatch setup"],
    "environment-read",
  ),
  bot_routine_no_update: tool(
    ["Skip", "Skipping", "Skipped", "bot routine update"],
    "thread-update",
  ),
  bot_spawn_thread: tool(["Spawn", "Spawning", "Spawned", "a bot thread"], "thread-create"),
  bot_list_threads: tool(["List", "Listing", "Listed", "bot threads"], "thread-list"),
  bot_memory_read: tool(["Read", "Reading", "Read", "bot memory"], "thread-read"),
  bot_memory_write: tool(["Write", "Writing", "Wrote", "bot memory"], "thread-update"),
  bot_playbook_list: tool(["List", "Listing", "Listed", "bot playbooks"], "thread-list"),
  bot_playbook_save: tool(["Save", "Saving", "Saved", "a bot playbook"], "thread-update"),
  bot_handoff_create: tool(["Create", "Creating", "Created", "a bot handoff"], "thread-update"),
  bot_connected_apps_list: tool(
    ["List", "Listing", "Listed", "connected bot apps"],
    "environment-links",
  ),
  mn_thread_move_workspace: tool(["Move", "Moving", "Moved", "thread workspace"], "thread-update"),
  mn_thread_diff: tool(["Inspect", "Inspecting", "Inspected", "thread diffs"], "thread-read"),
  mn_thread_checkpoint_rollback: tool(
    ["Rollback", "Rolling back", "Rolled back", "thread checkpoint"],
    "thread-update",
  ),
  mn_thread_inspect: tool(["Inspect", "Inspecting", "Inspected", "thread details"], "thread-read"),
  mn_thread_sessions: tool(["Scan", "Scanning", "Scanned", "provider sessions"], "thread-list"),
  mn_project_create_from_thread: tool(
    ["Promote", "Promoting", "Promoted", "thread into project"],
    "project-create",
  ),
  mn_project_ensure_scratch: tool(
    ["Ensure", "Ensuring", "Ensured", "scratch project"],
    "project-create",
  ),
  mn_project_files: tool(["Access", "Accessing", "Accessed", "project files"], "project-read"),
  mn_workspace_folders: tool(
    ["Inspect", "Inspecting", "Inspected", "workspace folders"],
    "project-read",
  ),
  mn_vcs_worktree: tool(["Manage", "Managing", "Managed", "git worktree"], "worktree-handoff"),
  mn_vcs_git: tool(["Run", "Running", "Ran", "git operation"], "worktree-status"),
  mn_environment_diagnostics: tool(
    ["Read", "Reading", "Read", "environment diagnostics"],
    "environment-read",
  ),
  mn_scheduled_task_webhooks: tool(
    ["Manage", "Managing", "Managed", "scheduled task webhooks"],
    "schedule-update",
  ),
  memory_restore: tool(["Restore", "Restoring", "Restored", "a memory note"], "thread-update"),
  mn_mcp_approvals_list: tool(["List", "Listing", "Listed", "MCP approvals"], "mcp-server-list"),
  mn_continuity_status: tool(["Check", "Checking", "Checked", "continuity status"], "thread-list"),
  mn_preview_control_get: tool(
    ["Read", "Reading", "Read", "preview control state"],
    "browser",
    "browser",
  ),
  bot_manage: tool(["Manage", "Managing", "Managed", "a bot"], "thread-update"),
  training_manage: tool(["Manage", "Managing", "Managed", "model training"], "thread-update"),
  mn_issue_manage: tool(["Manage", "Managing", "Managed", "issue details"], "read-issue"),
} satisfies Record<string, T3McpToolDefinition>;

/** Every T3 MCP tool with row and summary copy; the server type-checks its toolkits against it. */
export type T3McpToolId = keyof typeof T3_MCP_TOOL_DEFINITIONS;

const T3_MCP_TOOLS: Readonly<Record<string, T3McpToolDefinition>> = T3_MCP_TOOL_DEFINITIONS;

export const T3_MCP_TOOL_NAMES: ReadonlySet<string> = new Set(Object.keys(T3_MCP_TOOLS));

function normalizeT3McpToolLabel(value: string): string {
  return value.replace(/\s+(?:complete|completed)\s*$/i, "").trim();
}

// Timelines resolve every work row's tool name on each update; names repeat across updates.
// ACP titles can carry whole commands, so long labels are parsed but not kept.
const toolNameCache = new Map<string, string | null>();
const TOOL_NAME_CACHE_LIMIT = 10_000;
const TOOL_NAME_CACHE_MAX_KEY_LENGTH = 256;

function canonicalizeMcpToolName(name: string): string {
  if (Object.hasOwn(T3_MCP_TOOLS, name)) return name;
  if (name.startsWith("t3_")) {
    const mnName = `mn_${name.slice(3)}`;
    if (Object.hasOwn(T3_MCP_TOOLS, mnName)) return mnName;
  }
  return name;
}

function resolveT3McpToolName(value: string): string | null {
  if (value.length > TOOL_NAME_CACHE_MAX_KEY_LENGTH) {
    const parsed = parseT3McpToolName(value);
    return parsed === null ? null : canonicalizeMcpToolName(parsed);
  }
  const cached = toolNameCache.get(value);
  if (cached !== undefined) return cached;
  const parsed = parseT3McpToolName(value);
  const name = parsed === null ? null : canonicalizeMcpToolName(parsed);
  if (toolNameCache.size >= TOOL_NAME_CACHE_LIMIT) toolNameCache.clear();
  toolNameCache.set(value, name);
  return name;
}

// ACP tool prefixes vary; match loosely but require a known display-name entry.
function parseT3McpToolName(value: string): string | null {
  const label = normalizeT3McpToolLabel(value);
  const mcpMatch = /^mcp__(?<server>.+?)__(?<tool>.+)$/i.exec(label);
  if (mcpMatch?.groups) {
    const { server, tool } = mcpMatch.groups;
    return server !== undefined &&
      tool !== undefined &&
      T3_MCP_SERVER_ALIASES.has(server.toLowerCase())
      ? tool
      : null;
  }

  const namespaceMatch =
    /^(?<server>mncode[-_]direct|mncode|mn[-_]code|t3[-_]code[-_]direct|t3-code|t3_code|t3code)(?:[.:/]|\s*·\s*)(?<tool>.+)$/i.exec(
      label,
    );
  if (namespaceMatch?.groups) {
    return namespaceMatch.groups.tool ?? null;
  }

  const prefixed =
    /^(?:mcp[-_]{1,2})?(?:mncode|mn[-_ ]?code|t3[-_ ]?code)(?:__|[-_.:/ ])(?<tool>.+)$/i.exec(
      label,
    );
  const candidate = prefixed?.groups?.tool ?? label;
  const canonical = canonicalizeMcpToolName(candidate);
  if (Object.hasOwn(T3_MCP_TOOLS, canonical)) return canonical;
  // OpenCode 2 thread prefixes can contain underscores; choose the longest known tool-name suffix.
  if (!/^(?:mncode|t3-code)-/i.test(label)) return null;
  let longest: string | null = null;
  for (const tool of Object.keys(T3_MCP_TOOLS)) {
    const legacy = tool.startsWith("mn_") ? `t3_${tool.slice(3)}` : undefined;
    if (
      (label.endsWith(`_${tool}`) || (legacy !== undefined && label.endsWith(`_${legacy}`))) &&
      tool.length > (longest?.length ?? 0)
    ) {
      longest = tool;
    }
  }
  return longest;
}

export function isT3McpServerName(server: string): boolean {
  return T3_MCP_SERVER_ALIASES.has(server.toLowerCase());
}

export function resolveT3McpToolId(toolName: string | null | undefined): string | null {
  const name = toolName == null ? null : resolveT3McpToolName(toolName);
  return name !== null && Object.hasOwn(T3_MCP_TOOLS, name) ? name : null;
}

type SummaryInput = Readonly<Record<string, unknown>>;

const asSummaryInput = (input: unknown): SummaryInput | undefined =>
  typeof input === "object" && input !== null ? (input as SummaryInput) : undefined;

/** Action tools present each call as the single-purpose tool its action replaced. */
const ACTION_TOOLS: Readonly<Record<string, (action: string) => string | undefined>> = {
  preview_act: (action) => `preview_${action}`,
  mn_queue: (action) => `mn_queue_${action}`,
  mn_pending_request: (action) => `mn_pending_request_${action}`,
  mn_thread_transfer: (action) =>
    ({ fork: "mn_thread_fork", merge_back: "mn_thread_merge_back", status: "mn_thread_transfers" })[
      action
    ],
};

/** Pass the call's input so an action tool resolves to the labels and summary of its action. */
export function resolveT3McpToolDefinition(
  toolName: string | null | undefined,
  input?: unknown,
): T3McpToolDefinition | null {
  const name = toolName == null ? null : resolveT3McpToolName(toolName);
  if (name === null || !Object.hasOwn(T3_MCP_TOOLS, name)) return null;
  const fields = asSummaryInput(input);
  if (name === "pull_request_list") {
    const query = fields?.query ?? asSummaryInput(fields?.args)?.query;
    if (typeof query === "string" && query.trim() !== "") return PULL_REQUEST_SEARCH;
  }
  if (name === "mn_mcp_server_update" && fields?.server === null) return MCP_SERVER_REMOVE;
  const action = fields?.action;
  const actionTool = typeof action === "string" ? ACTION_TOOLS[name]?.(action) : undefined;
  return actionTool !== undefined && Object.hasOwn(T3_MCP_TOOLS, actionTool)
    ? T3_MCP_TOOLS[actionTool]!
    : T3_MCP_TOOLS[name]!;
}

/** Tools whose summary depends on which fields a call sets. */
const ACTION_SUMMARIES: Readonly<
  Record<string, (input: SummaryInput) => T3McpToolSummaryAction | undefined>
> = {
  mn_thread_configure: ({ modelSelection, interactionMode, runtimeMode }) =>
    modelSelection === undefined && interactionMode === undefined && runtimeMode === undefined
      ? "thread-configuration"
      : "thread-configure",
  schedule_task: ({ scheduledTaskId }) =>
    scheduledTaskId === undefined ? "schedule-create" : "schedule-update",
};

export function resolveT3McpSummaryAction(
  toolName: string | null | undefined,
  input: unknown,
): T3McpToolSummaryAction | null {
  const definition = resolveT3McpToolDefinition(toolName, input);
  if (definition === null) return null;
  const summarize = ACTION_SUMMARIES[resolveT3McpToolName(toolName!) ?? ""];
  const fields = asSummaryInput(input);
  return (fields && summarize?.(fields)) ?? definition.summaryAction;
}

export function resolveT3McpToolPresentation(
  toolName: string | null | undefined,
  input?: unknown,
): T3McpToolPresentation | null {
  const definition = resolveT3McpToolDefinition(toolName, input);
  return definition === null ? null : { displayName: definition.displayName, logo: "t3-code" };
}
