import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const AGENT_RULE_IDS = [
  "1.1",
  "1.2",
  "1.3",
  "1.4",
  "1.5",
  "1.6",
  "1.7",
  "1.8",
  "2.1",
  "2.2",
  "2.3",
  "3.1",
  "3.2",
  "4.1",
  "4.2",
  "4.3",
  "5.1",
  "6.1",
  "6.2",
  "6.3",
  "7.1",
  "7.2",
  "7.3",
  "7.4",
  "8.1",
  "8.2",
  "8.3",
  "8.4",
] as const;

export type AgentRuleId = (typeof AGENT_RULE_IDS)[number];

export const AgentRuleId = Schema.Literals(AGENT_RULE_IDS);

export type AgentRuleGroup =
  | "orchestration"
  | "visuals"
  | "devices"
  | "acp"
  | "pullRequests"
  | "runtime"
  | "adapters"
  | "mcpTools";

export type AgentRuleCategory = "structural" | "policy";

export interface AgentRuleDefinition {
  readonly id: AgentRuleId;
  readonly group: AgentRuleGroup;
  readonly category: AgentRuleCategory;
  readonly title: string;
  readonly summary: string;
  readonly providers: string;
  readonly curatedDefaultEnabled: boolean;
  readonly strictDefaultEnabled: boolean;
  readonly curatedText: string;
  readonly strictText: string;
}

export const AgentRuleOverride = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  customText: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(16_000))),
});
export type AgentRuleOverride = typeof AgentRuleOverride.Type;

export const AgentRulesSettings = Schema.Struct({
  strictMode: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  overrides: Schema.Record(Schema.String, AgentRuleOverride).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed({})),
  ),
});
export type AgentRulesSettings = typeof AgentRulesSettings.Type;

export const DEFAULT_AGENT_RULES_SETTINGS: AgentRulesSettings = {
  strictMode: false,
  overrides: {},
};

export const AgentRulesSettingsPatch = Schema.Struct({
  strictMode: Schema.optionalKey(Schema.Boolean),
  overrides: Schema.optionalKey(Schema.Record(Schema.String, Schema.NullOr(AgentRuleOverride))),
});
export type AgentRulesSettingsPatch = typeof AgentRulesSettingsPatch.Type;

export const AGENT_RULE_GROUPS: ReadonlyArray<{
  readonly id: AgentRuleGroup;
  readonly title: string;
  readonly description: string;
}> = [
  {
    id: "orchestration",
    title: "Orchestration & Delegation",
    description: "Subagents, delegate_task, threads, linked machines, secrets, and MCP config.",
  },
  {
    id: "visuals",
    title: "Visuals & Browser",
    description: "html_preview/html_render charts and preview_* shared browser rules.",
  },
  {
    id: "devices",
    title: "Mobile Devices",
    description: "iOS Simulator / Android Emulator Device panel guidance and Claude subagent hook.",
  },
  {
    id: "acp",
    title: "ACP Modes & Fallback",
    description: "Plan/Default interaction mode, deferred tool proxy, and terminal MCP fallback.",
  },
  {
    id: "pullRequests",
    title: "Pull Requests & Issues",
    description: "PR/issue linking, watch_pull_request, and forge CLI preferences.",
  },
  {
    id: "runtime",
    title: "Runtime, Feedback & Workspace",
    description:
      "Harness identity, file links, feedback instructions, and multi-folder workspaces.",
  },
  {
    id: "adapters",
    title: "Provider Adapter Rules",
    description: "Claude, Cursor, Structured Output, and Codex fallback instructions.",
  },
  {
    id: "mcpTools",
    title: "MCP Tool Descriptions & Responses",
    description: "Rules embedded directly inside MCP tool schemas and handler payloads.",
  },
];

const economicalToolUse =
  "- Search first. Read relevant lines. Reuse unchanged results. Show log excerpts, exit status and log path. Resume at the last verified step. One goal per delegate. Keep required reviews.";

export const AGENT_RULES_CATALOG: ReadonlyArray<AgentRuleDefinition> = [
  {
    id: "1.1",
    group: "orchestration",
    category: "policy",
    title: "Native subagents vs delegate_task",
    summary: "Guides when to use native subagents vs cross-provider/worktree delegate_task.",
    providers: "All providers",
    curatedDefaultEnabled: true,
    strictDefaultEnabled: true,
    curatedText:
      '- Subagents: prefer native tools with your provider. Use `delegate_task` for another provider\'s model, custom `target.options` or isolation (`isolation:"worktree"`). Use Workflow when helpful or requested.',
    strictText:
      "- Subagents: use your native tool when the child uses your provider, a model it offers and no settings beyond yours (Claude `Agent`, `run_in_background:false`; Codex `spawn_agent`, then wait). Use `delegate_task` for another provider's model, user-asked settings, a separate checkout (`isolation:\"worktree\"`), or `delegate_task` by name. A native type on another provider's model counts too. Background agent: `delegate_task`, never a background `Agent`. Workflow only when asked.",
  },
  {
    id: "1.2",
    group: "orchestration",
    category: "policy",
    title: "Provider/model fallback & CLI transparency",
    summary: "Curated: state which provider/CLI is being used instead of forbidding fallback.",
    providers: "All providers",
    curatedDefaultEnabled: true,
    strictDefaultEnabled: true,
    curatedText:
      "- Call `orchestrator_capabilities` before the first `delegate_task` per thread. Repeat only on error or provider change. Settings go in `target.options`. If a requested provider or model is unavailable, clearly state which provider, model, or CLI you are using instead.",
    strictText:
      "- Call `orchestrator_capabilities` once per thread, before the first `delegate_task`. Again only after an error or a user-named provider change. Settings go in `target.options`. Provider or model unavailable: say so. Never switch unasked or fall back to native tools, Workflow or CLIs. Never make a child's checkout in the shell or in `task`.",
  },
  {
    id: "1.3",
    group: "orchestration",
    category: "structural",
    title: "Delegate lifecycle (no polling, task_cancel, child recursion)",
    summary: "Prevents polling loops on running delegates and enforces clean task_cancel.",
    providers: "All providers",
    curatedDefaultEnabled: true,
    strictDefaultEnabled: true,
    curatedText: `- Each delegated review or re-check needs a fresh \`delegate_task\` (brief, findings, objections), never a \`mn_thread_send\`. Fix small findings yourself. If asked for fewer or no delegates, \`task_cancel\` the extras. Start no replacement.
- Follow a running delegate's \`next\`. Don't poll it (\`task_status\`, \`sleep\`, watchers, Monitor, ScheduleWakeup). For replaced or unneeded runs use \`task_cancel\`, never \`mn_thread_interrupt\` on a \`childThreadId\`.
- Children must work alone unless explicitly asked to delegate.`,
    strictText: `- Every new delegate review or re-check is a new \`delegate_task\` (brief, findings, objections), never a \`mn_thread_send\`. Fix small review findings yourself; start no delegate for them. When told to proceed without a delegate, or to run fewer, \`task_cancel\` the extras. Start no replacement.
- Follow a running delegate's \`next\`. Don't poll it (\`task_status\`, \`sleep\`, watchers, Monitor, ScheduleWakeup). Stop a delegate run you replace or no longer need with \`task_cancel\`, never \`mn_thread_interrupt\` on a \`childThreadId\`.
- As a subagent or child, do the work yourself. Start no subagents unless your task says to.`,
  },
  {
    id: "1.4",
    group: "orchestration",
    category: "structural",
    title: "Top-level thread creation (mn_thread_launch / create_threads)",
    summary: "Prevents spawning sidebar threads unless requested and documents workspaceStrategy.",
    providers: "All providers",
    curatedDefaultEnabled: true,
    strictDefaultEnabled: true,
    curatedText:
      '- `mn_thread_launch` and `create_threads` make new top-level threads, only when the user asks for a new thread. "Subagent", "delegate", and "parallel" never mean one. Worktree thread: set `workspaceStrategy`. Honor a requested base. Otherwise independent work uses the default branch as `remote/branch` with `startFromOrigin:true`; with no remote, use the local default. Required unpublished commits and dependent work use their local base. Shell worktrees don\'t bind it, and no checkout setup in its prompt. No `workspaceStrategy`: project root, not your worktree.',
    strictText:
      '- `mn_thread_launch` and `create_threads` make new top-level threads, only when the user asks for a new thread. "Subagent", "delegate", and "parallel" never mean one. Worktree thread: set `workspaceStrategy`. Honor a requested base. Otherwise independent work uses the default branch as `remote/branch` with `startFromOrigin:true`; with no remote, use the local default. Required unpublished commits and dependent work use their local base. Shell worktrees don\'t bind it, and no checkout setup in its prompt. No `workspaceStrategy`: project root, not your worktree.',
  },
  {
    id: "1.5",
    group: "orchestration",
    category: "structural",
    title: "Thread reading, links verbatim & linked environments",
    summary: "Use mn_thread_read, verbatim thread links, and mn_environment_links/handoff.",
    providers: "All providers",
    curatedDefaultEnabled: true,
    strictDefaultEnabled: true,
    curatedText: `- Given a thread id, \`mn_thread_read\` it before you answer about it. Asked to settle a thread, this one too: \`mn_thread_organize\`.
- Another machine: \`mn_environment_links\` lists linked ones. Pass its \`environmentId\` and that machine's \`threadId\` to mncode tools. Continuing this thread there: \`mn_thread_handoff\`, not a delegate.
- Unlinked ("delegate this to my vps"): \`mn_environment_link\` with a \`hint\` from the user's words, never a pairing code in chat. No link tools: say to enable Settings → Labs → Linked environments.
- In your reply, mention a thread by its \`link\`, verbatim, never a plain title or bare id.`,
    strictText: `- Given a thread id, \`mn_thread_read\` it before you answer about it. Asked to settle a thread, this one too: \`mn_thread_organize\`.
- Another machine: \`mn_environment_links\` lists linked ones. Pass its \`environmentId\` and that machine's \`threadId\` to mncode tools. Continuing this thread there: \`mn_thread_handoff\`, not a delegate.
- Unlinked ("delegate this to my vps"): \`mn_environment_link\` with a \`hint\` from the user's words, never a pairing code in chat. No link tools: say to enable Settings → Labs → Linked environments.
- In your reply, mention a thread by its \`link\`, verbatim, never a plain title or bare id.`,
  },
  {
    id: "1.6",
    group: "orchestration",
    category: "structural",
    title: "Secrets (request_secret), sudo & schedule_task",
    summary: "Keeps credentials out of chat transcripts and prevents eager scheduled runs.",
    providers: "All providers",
    curatedDefaultEnabled: true,
    strictDefaultEnabled: true,
    curatedText: `- A login, token, PIN, pairing code or sudo password only the user can give: call \`request_secret\`, not a chat ask or a handoff. Not for access you have. Sudo: if \`sudo -n <cmd>\` needs a password, use \`delivery: "file"\` and run \`sudo -S -p '' <cmd> < "$file"\`; the password takes stdin, so give other input as a file argument. Asked only to schedule: \`schedule_task\` without running its prompt.
- mncode tools may load late. Try the name once before you call it absent.`,
    strictText: `- A login, token, PIN, pairing code or sudo password only the user can give: call \`request_secret\`, not a chat ask or a handoff. Not for access you have. Sudo: if \`sudo -n <cmd>\` needs a password, use \`delivery: "file"\` and run \`sudo -S -p '' <cmd> < "$file"\`; the password takes stdin, so give other input as a file argument. Asked only to schedule: \`schedule_task\` without running its prompt.
- mncode tools may load late. Try the name once before you call it absent.`,
  },
  {
    id: "1.7",
    group: "orchestration",
    category: "policy",
    title: "MCP server updates (mn_mcp_server_update)",
    summary:
      "Curated: prefer mn_mcp_server_update for mncode's own MCP config without blocking other harnesses.",
    providers: "All providers",
    curatedDefaultEnabled: true,
    strictDefaultEnabled: true,
    curatedText:
      "- For mncode agents' MCP server changes, prefer `mn_mcp_server_update` over live `settings.json` edits.",
    strictText:
      "- Adding or changing an MCP server for mncode's agents: `mn_mcp_server_update`, never settings.json.",
  },
  {
    id: "1.8",
    group: "orchestration",
    category: "policy",
    title: "Focused reads and resumptions",
    summary: "Use bounded tool output and carry verified work into retries and delegation.",
    providers: "All providers",
    curatedDefaultEnabled: true,
    strictDefaultEnabled: true,
    curatedText: economicalToolUse,
    strictText: economicalToolUse,
  },
  {
    id: "2.1",
    group: "visuals",
    category: "policy",
    title: "Inline charts & visuals (html_preview / html_render)",
    summary:
      "Curated: suggests html_preview/html_render for inline visuals without conflicting with htmlgate.",
    providers: "All providers",
    curatedDefaultEnabled: true,
    strictDefaultEnabled: true,
    curatedText:
      "- To display an inline chart or visual directly inside this thread, pass HTML to `html_preview` then `html_render` (avoid starting a local server just to display it). For an image to export or post elsewhere, write a `.png` file.",
    strictText:
      "- Answer data with a trend or comparison with a chart and show any visual the user asks for here: pass an HTML file path or inline HTML to `html_preview`, then `html_render`. A screenshot on disk or a text description doesn't show it. Never start a server for it. Page tools write only on user request. Never use them to show results. Asked for an image to post, send or use elsewhere: a `.png` file and its path, never `html_render`.",
  },
  {
    id: "2.2",
    group: "visuals",
    category: "policy",
    title: "Ban on unasked preview_* verification",
    summary: "Disabled in curated mode so agents can verify frontend edits in a real browser.",
    providers: "All providers",
    curatedDefaultEnabled: false,
    strictDefaultEnabled: true,
    curatedText: "",
    strictText:
      "- Never use `preview_*` unasked to verify or show your own edit. Use them when the current request asks for browser work, including recording edits, or names a page or tab. Don't repeat preview calls from an earlier turn. Public pages: web fetch or search unless browser work was asked; then preview tools only, no web fetch. Close a tab you opened before you reply, unless the user asked for it or uses it.",
  },
  {
    id: "2.3",
    group: "visuals",
    category: "policy",
    title: "Shared browser preference (## mncode browser)",
    summary: "Curated: prefers preview_* when sharing browser work without hard 2-failure lock-in.",
    providers: "Codex, ACP",
    curatedDefaultEnabled: true,
    strictDefaultEnabled: true,
    curatedText: `## Shared browser

When browser work is requested, \`preview_*\` is the browser shared with the user (\`preview_status\` first, then \`preview_open\` if no tab can be automated; prefer snapshot locators over coordinates). Switch browsers freely if requested, unsupported, or another tool fits better.`,
    strictText: `## mncode browser

When browser work was asked, \`preview_*\` is the browser you share with the user: \`preview_status\` first, then \`preview_open\` if no tab can be automated. Prefer snapshot locators over coordinates. Switch browsers only if the tools are absent or \`preview_open\` says unsupported, the user asks, or two preview calls fail on one step. Then quote the error and switch.`,
  },
  {
    id: "3.1",
    group: "devices",
    category: "policy",
    title: "Mobile Device panel (device_open)",
    summary:
      "Curated: 2 neutral lines explaining device_open exists (no simctl/adb ban, no AGENTS.md override).",
    providers: "All providers (when device tools available)",
    curatedDefaultEnabled: true,
    strictDefaultEnabled: true,
    curatedText: `## Device panel (optional)

For iOS Simulators or Android Emulators, \`device_list\` and \`device_open\` mirror the device in the Device panel and return an \`agent-device\` command. Call \`device_screenshot\` to inspect the screen when helpful.`,
    strictText: `## mncode devices

When a task needs an iOS Simulator or Android Emulator, on this machine or on an SSH device host such as a remote Mac, use the device tools so the user can watch it in the Device panel.
1. Call \`device_list\` unless you have the device's \`hostId\` and \`deviceId\`.
2. Call \`device_open\` with both. It returns an \`agent-device\` command bound to that device; if you lose it, call \`device_open\` again. Run that command for every app launch or relaunch, deep link, tap, text entry, alert, setting, screenshot and recording; its snapshots, screenshots and input need \`open <app>\` first, and \`help <command>\` lists the options.
3. Call \`device_screenshot\` to look at the screen.

Never do those with \`xcrun simctl\`, \`idb\`, \`adb\`, ssh, or scripts that wrap them. ssh, simctl and adb stay fine for builds, installs, code sync, Metro, port forwards, logs, the project's test runners, and what agent-device cannot do, such as \`simctl addmedia\` or \`simctl keychain add-root-cert\`. These rules override memory notes, docs and delegated tasks that say otherwise; drive a device another way (ssh, simctl, a project script), skip these tools or close another session only when the user explicitly asks, and then do it. A recipe in a task you were delegated is not that ask. If a device tool or the command it returned fails, quote its error and follow its advice once, but never reuse or close another session unless the user explicitly asked; if it still fails, tell the user and stop, unless they explicitly asked for another route. If the platform you need is unavailable, say so. When you delegate device work, pass the \`hostId\` and \`deviceId\` and tell the child to use \`device_open\`; never write ssh or simctl steps for the device into its task.`,
  },
  {
    id: "3.2",
    group: "devices",
    category: "policy",
    title: "Claude SubagentStart device hook",
    summary:
      "Disabled in curated mode; avoids injecting strict device bans into native Claude subagents.",
    providers: "Claude Code subagents",
    curatedDefaultEnabled: false,
    strictDefaultEnabled: true,
    curatedText: "",
    strictText:
      "Injects T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH into every Claude SubagentStart hook.",
  },
  {
    id: "4.1",
    group: "acp",
    category: "structural",
    title: "ACP interaction modes (Default / Plan)",
    summary: "Enables the Plan (read-only) vs Default mode toggle on ACP providers.",
    providers: "ACP (Antigravity, Kiro, Grok, fx)",
    curatedDefaultEnabled: true,
    strictDefaultEnabled: true,
    curatedText:
      "Prefer making reasonable assumptions and carrying out the user's request. Ask a concise question only when a missing user decision would materially change the result. Treat this mode as active until mncode supplies a different interaction-mode instruction.",
    strictText:
      "Prefer making reasonable assumptions and carrying out the user's request. Ask a concise question only when a missing user decision would materially change the result. Treat this mode as active until mncode supplies a different interaction-mode instruction.",
  },
  {
    id: "4.2",
    group: "acp",
    category: "structural",
    title: "ACP terminal MCP fallback (acp-mcp-call)",
    summary: "Fallback command when an ACP agent accepts MCP config without exposing MCP tools.",
    providers: "ACP",
    curatedDefaultEnabled: true,
    strictDefaultEnabled: true,
    curatedText:
      'ACP fallback: if the mncode tools are absent and `T3_ACP_MCP_NODE` is present, call them through the terminal: `ELECTRON_RUN_AS_NODE=1 "$T3_ACP_MCP_NODE" ${T3_ACP_MCP_ENTRYPOINT:+"$T3_ACP_MCP_ENTRYPOINT"} acp-mcp-call orchestrator_capabilities \'{}\'` (`T3_ACP_MCP_ENTRYPOINT` is unset for a standalone executable). Delegate with `acp-mcp-call delegate_task \'{"task":"...","target":{"providerInstanceId":"...","model":"..."},"mode":"async","clientRequestId":"..."}\'`. On Windows, run `T3_ACP_MCP_CALL` instead and pipe the JSON to stdin, as in PowerShell `\'{} \' | & $env:T3_ACP_MCP_CALL orchestrator_capabilities -`, writing non-ASCII characters as `\\uXXXX` escapes.',
    strictText:
      'ACP fallback: if the mncode tools are absent and `T3_ACP_MCP_NODE` is present, call them through the terminal: `ELECTRON_RUN_AS_NODE=1 "$T3_ACP_MCP_NODE" ${T3_ACP_MCP_ENTRYPOINT:+"$T3_ACP_MCP_ENTRYPOINT"} acp-mcp-call orchestrator_capabilities \'{}\'` (`T3_ACP_MCP_ENTRYPOINT` is unset for a standalone executable). Delegate with `acp-mcp-call delegate_task \'{"task":"...","target":{"providerInstanceId":"...","model":"..."},"mode":"async","clientRequestId":"..."}\'`. On Windows, run `T3_ACP_MCP_CALL` instead and pipe the JSON to stdin, as in PowerShell `\'{} \' | & $env:T3_ACP_MCP_CALL orchestrator_capabilities -`, writing non-ASCII characters as `\\uXXXX` escapes.',
  },
  {
    id: "4.3",
    group: "acp",
    category: "structural",
    title: "ACP deferred tool proxy (tool_search / tool_call)",
    summary: "Teaches Antigravity/ACP how to load deferred MCP tools on demand.",
    providers: "ACP (deferred-proxy)",
    curatedDefaultEnabled: true,
    strictDefaultEnabled: true,
    curatedText:
      "Deferred mncode tools: only core orchestration tools, `tool_search`, and `tool_call` are declared directly. For any mncode tool not declared directly (including `delegate_task` if omitted, or optional tools like `preview_*`, `device_*`, `html_preview`, `html_render`, `mn_thread_*`, `mn_project_*`, `mn_worktree_*`, pull requests, `schedule_task`, `request_secret`, etc.), call `tool_search` to get its schema and `tool_call({ name, arguments })` to run it.",
    strictText:
      "Deferred mncode tools: only core orchestration tools, `tool_search`, and `tool_call` are declared directly. For any mncode tool not declared directly (including `delegate_task` if omitted, or optional tools like `preview_*`, `device_*`, `html_preview`, `html_render`, `mn_thread_*`, `mn_project_*`, `mn_worktree_*`, pull requests, `schedule_task`, `request_secret`, etc.), call `tool_search` to get its schema and `tool_call({ name, arguments })` to run it.",
  },
  {
    id: "5.1",
    group: "pullRequests",
    category: "policy",
    title: "Pull request & issue linking (<pull_request_linking>)",
    summary: "Curated: keeps PR linking and no-polling while allowing gh/forge CLIs freely.",
    providers: "All providers",
    curatedDefaultEnabled: true,
    strictDefaultEnabled: true,
    curatedText: `Link each PR you create, take over, or push to via \`link_pull_request\` (or \`link_pull_requests\`, full URL, every stack layer) since CLI tools don't link automatically. Skip PRs you only read or review. Call \`watch_pull_request\` when monitoring checks or reviews (end your turn instead of polling with \`sleep\`, loops, or \`gh --watch\`), and \`unwatch_pull_request\` before handback. Delegated children never watch; end PR work with \`PR <full URL>, head <SHA>, checks and reviews <state>\`. You may use either \`pull_request_*\` tools or forge CLIs like \`gh\` as appropriate. If available, call \`link_issue\` for issues you take on or file.`,
    strictText: `Link each PR you create, take over, or push to: link_pull_request, or link_pull_requests for several, full URL, every stack layer, as your next call. Host tools don't link for you. If linking fails, say so. Skip PRs you only read or review and PRs named only as background. Call watch_pull_request when asked to monitor or babysit, or when work you were asked to do, such as a merge, still waits on checks or reviews, even after an earlier unwatch. Finish any needed branch update and push first, then watch and end your turn. Otherwise act now or hand back. Delegated children never watch, even if the brief says babysit. After PR work, a child's last line is: PR <full URL>, head <SHA>, checks and reviews <state>. Links and watches persist across pushes. For PR waits, no sleep, loops, gh --watch, Monitor or ScheduleWakeup. Before handback, call unwatch_pull_request on any PR you watch. For PRs and their checks, prefer pull_request_* tools, ci_logs and ci_rerun over forge CLIs; if the user asks for a CLI, use it. pull_request_create links for you.
If available, call link_issue for each issue you take on or file, even via CLI; skip issues you only read.`,
  },
  {
    id: "6.1",
    group: "runtime",
    category: "structural",
    title: "Runtime identity & clickable file links (<runtime_info>)",
    summary: "Provides harness/model identity and absolute file link syntax for the files viewer.",
    providers: "All providers",
    curatedDefaultEnabled: true,
    strictDefaultEnabled: true,
    curatedText:
      "You can embed images, video, and audio using Markdown image syntax with absolute file paths. Link every other file you cite or produce by its absolute path, as in [http.ts:42](/abs/path/http.ts:42), so the user can open it in mncode's files viewer.",
    strictText:
      "You can embed images, video, and audio using Markdown image syntax with absolute file paths. Link every other file you cite or produce by its absolute path, as in [http.ts:42](/abs/path/http.ts:42), so the user can open it in mncode's files viewer.",
  },
  {
    id: "6.2",
    group: "runtime",
    category: "policy",
    title: "Upstream T3 agent feedback instructions",
    summary: "Disabled in curated mode; avoids sending bug reports to the upstream mncode team.",
    providers: "All providers",
    curatedDefaultEnabled: false,
    strictDefaultEnabled: true,
    curatedText: "",
    strictText:
      "`mn_feedback` reports are wanted and cheap. Send one, then continue, when a mncode tool or `t3` command fails or gives a wrong result, the user corrects how you use mncode, or a T3 capability you looked for is missing.",
  },
  {
    id: "6.3",
    group: "runtime",
    category: "structural",
    title: "Multi-folder workspace map (<workspace_folders>)",
    summary: "Lists attached folders and Git repositories in multi-folder threads.",
    providers: "All providers (multi-folder only)",
    curatedDefaultEnabled: true,
    strictDefaultEnabled: true,
    curatedText:
      "This project spans several folders. Each Git repository has its own history and branches: run Git commands inside the repository you change, and commit each one separately.",
    strictText:
      "This project spans several folders. Each Git repository has its own history and branches: run Git commands inside the repository you change, and commit each one separately.",
  },
  {
    id: "7.1",
    group: "adapters",
    category: "structural",
    title: "Claude background wait & mid-turn send_to_user",
    summary: "Helps Claude wait on background tasks and emit full mid-turn text via send_to_user.",
    providers: "Claude Code",
    curatedDefaultEnabled: true,
    strictDefaultEnabled: true,
    curatedText: `### Background work you wait on

To wait for a background command or Monitor, call \`mn_background_wait\` with \`taskIds: ["<id>"]\` before ending your turn. If only the user can end it (a sign-in), add \`needsUserAction: true\`. Do not mark work you leave running, or PRs.

### Text the user must read mid-turn

Text you write before a tool call may reach the user only as a one-line summary. When the user must read something in full before your turn ends, such as a draft, a code block, or what a question you're about to ask refers to, send it with \`send_to_user\`. Put everything else in your final reply.`,
    strictText: `### Background work you wait on

To wait for a background command or Monitor, call \`mn_background_wait\` with \`taskIds: ["<id>"]\` before ending your turn. If only the user can end it (a sign-in), add \`needsUserAction: true\`. Do not mark work you leave running, or PRs.

### Text the user must read mid-turn

Text you write before a tool call may reach the user only as a one-line summary. When the user must read something in full before your turn ends, such as a draft, a code block, or what a question you're about to ask refers to, send it with \`send_to_user\`. Put everything else in your final reply.`,
  },
  {
    id: "7.2",
    group: "adapters",
    category: "structural",
    title: "Cursor background shell wait",
    summary: "Teaches Cursor to call mn_background_wait for background shells.",
    providers: "Cursor",
    curatedDefaultEnabled: true,
    strictDefaultEnabled: true,
    curatedText:
      'To wait for a background shell you started (tests, a build), call `mn_background_wait` with `taskIds: ["<shellId or pid>"]` (as strings) before you end your turn. It returns at once, and mncode wakes you when the shell exits. If it ends only after the user acts, such as approving a sign-in link you sent, also pass `needsUserAction: true`. Do not mark work you leave running, or PRs.',
    strictText:
      'To wait for a background shell you started (tests, a build), call `mn_background_wait` with `taskIds: ["<shellId or pid>"]` (as strings) before you end your turn. It returns at once, and T3 wakes you when the shell exits. If it ends only after the user acts, such as approving a sign-in link you sent, also pass `needsUserAction: true`. Do not mark work you leave running, or PRs.',
  },
  {
    id: "7.3",
    group: "adapters",
    category: "structural",
    title: "Structured output schema (mn_submit_output)",
    summary: "Injected only when a programmatic run declares an outputSchema.",
    providers: "All providers (structured runs)",
    curatedDefaultEnabled: true,
    strictDefaultEnabled: true,
    curatedText:
      "A program reads the result of this turn, not a person. When the work is done, call `mn_submit_output` with JSON matching the declared JSON Schema.",
    strictText:
      "A program reads the result of this turn, not a person. When the work is done, call `mn_submit_output` with JSON matching the declared JSON Schema.",
  },
  {
    id: "7.4",
    group: "adapters",
    category: "structural",
    title: "Codex Gateway fallback base prompt",
    summary:
      "Apache-2.0 Codex CLI base prompt used only for custom models without catalog metadata.",
    providers: "Codex Gateway",
    curatedDefaultEnabled: true,
    strictDefaultEnabled: true,
    curatedText:
      "Uses Codex CLI Apache-2.0 base prompt when a custom model lacks catalog instructions.",
    strictText:
      "Uses Codex CLI Apache-2.0 base prompt when a custom model lacks catalog instructions.",
  },
  {
    id: "8.1",
    group: "mcpTools",
    category: "policy",
    title: "MCP device_open response ban on simctl/adb/ssh",
    summary: "Disabled in curated mode; removes the hard CLI ban from device_open's JSON response.",
    providers: "MCP device_open handler",
    curatedDefaultEnabled: false,
    strictDefaultEnabled: true,
    curatedText: "",
    strictText:
      "Do not use simctl, idb, adb or ssh for those actions. They stay fine for builds, installs, code sync, Metro, port forwards, logs, test runners and what this command cannot do; come back to it for every UI action and screenshot so the user can watch.",
  },
  {
    id: "8.2",
    group: "mcpTools",
    category: "policy",
    title: "MCP preview_snapshot / preview_evaluate unasked ban",
    summary:
      "Disabled in curated mode; aligns preview tool descriptions with browser verification.",
    providers: "MCP preview_* tools",
    curatedDefaultEnabled: false,
    strictDefaultEnabled: true,
    curatedText: "",
    strictText:
      "Never use it unasked to verify your own edit, or to repeat a snapshot from an earlier turn. Show results with `html_render`, never page tools.",
  },
  {
    id: "8.3",
    group: "mcpTools",
    category: "policy",
    title: "MCP mn_feedback upstream team description",
    summary: "Disabled in curated mode; disables upstream mncode team feedback framing.",
    providers: "MCP mn_feedback tool",
    curatedDefaultEnabled: false,
    strictDefaultEnabled: true,
    curatedText: "",
    strictText:
      "Send feedback to the mncode team: a mncode tool or `t3` command that misbehaved, a confusing instruction, a missing capability, or anything about mncode the user asks you to send.",
  },
  {
    id: "8.4",
    group: "mcpTools",
    category: "policy",
    title: "MCP operational hints (task_status, request_secret, watch_pull_request)",
    summary: "Keeps helpful no-polling and secret-card reminders inside MCP tool descriptions.",
    providers: "MCP orchestrator & PR tools",
    curatedDefaultEnabled: true,
    strictDefaultEnabled: true,
    curatedText:
      "Keeps operational reminders in tool descriptions (no polling task_status, use request_secret card, end turn after watch_pull_request).",
    strictText:
      "Keeps operational reminders in tool descriptions (no polling task_status, use request_secret card, end turn after watch_pull_request).",
  },
];

const CATALOG_BY_ID = new Map<AgentRuleId, AgentRuleDefinition>(
  AGENT_RULES_CATALOG.map((rule) => [rule.id, rule]),
);

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).length;
}

export interface ResolvedAgentRule {
  readonly definition: AgentRuleDefinition;
  readonly enabled: boolean;
  readonly text: string;
  readonly defaultEnabled: boolean;
  readonly defaultText: string;
  readonly isEnabledOverridden: boolean;
  readonly isTextOverridden: boolean;
  readonly isCustomized: boolean;
  readonly bytes: number;
}

export function resolveAgentRule(
  id: AgentRuleId,
  settings?: AgentRulesSettings,
): ResolvedAgentRule {
  const definition = CATALOG_BY_ID.get(id)!;
  const strictMode = settings?.strictMode === true;
  const override = settings?.overrides[id];
  const defaultEnabled = strictMode
    ? definition.strictDefaultEnabled
    : definition.curatedDefaultEnabled;
  const defaultText = strictMode ? definition.strictText : definition.curatedText;
  const enabled = override?.enabled ?? defaultEnabled;
  const rawText = override?.customText ?? defaultText;
  // When a user manually enables a rule that has empty curated text, fall back to strictText so enabling it is meaningful.
  const text =
    enabled && rawText.trim().length === 0 && override?.customText === undefined
      ? definition.strictText
      : rawText;
  const isEnabledOverridden =
    override?.enabled !== undefined && override.enabled !== defaultEnabled;
  const isTextOverridden =
    override?.customText !== undefined && override.customText !== defaultText;
  return {
    definition,
    enabled,
    text,
    defaultEnabled,
    defaultText,
    isEnabledOverridden,
    isTextOverridden,
    isCustomized: isEnabledOverridden || isTextOverridden,
    bytes: enabled ? utf8ByteLength(text) : 0,
  };
}

export function isAgentRuleEnabled(id: AgentRuleId, settings?: AgentRulesSettings): boolean {
  return resolveAgentRule(id, settings).enabled;
}

export function getResolvedAgentRuleText(
  id: AgentRuleId,
  settings?: AgentRulesSettings,
): string | undefined {
  const resolved = resolveAgentRule(id, settings);
  if (!resolved.enabled) return undefined;
  const trimmed = resolved.text.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Prevents user-edited rule text from breaking ACP XML prompt delimiters. */
export function sanitizeAcpRuleText(value: string): string {
  return value
    .replaceAll("</t3_code_instructions>", "&lt;/t3_code_instructions&gt;")
    .replaceAll("<t3_code_instructions>", "&lt;t3_code_instructions&gt;")
    .replaceAll("</user_request>", "&lt;/user_request&gt;")
    .replaceAll("<user_request>", "&lt;user_request&gt;");
}

/** Splits instruction sections so no single Codex additionalContext entry exceeds maxBytes. */
export function chunkSectionsByUtf8Bytes(
  sections: ReadonlyArray<string>,
  maxBytes = 3_800,
): ReadonlyArray<string> {
  const out: Array<string> = [];
  for (const raw of sections) {
    const section = raw.trim();
    if (section.length === 0) continue;
    if (utf8ByteLength(section) <= maxBytes) {
      out.push(section);
      continue;
    }
    const paragraphs = section.split(/\n{2,}/);
    let current = "";
    for (const para of paragraphs) {
      const candidate = current ? `${current}\n\n${para}` : para;
      if (utf8ByteLength(candidate) <= maxBytes) {
        current = candidate;
      } else {
        if (current) out.push(current);
        if (utf8ByteLength(para) <= maxBytes) {
          current = para;
        } else {
          // Hard split oversized single paragraph on code point boundaries.
          let chunk = "";
          for (const ch of para) {
            if (utf8ByteLength(chunk + ch) > maxBytes) {
              if (chunk) out.push(chunk);
              chunk = ch;
            } else {
              chunk += ch;
            }
          }
          current = chunk;
        }
      }
    }
    if (current) out.push(current);
  }
  return out;
}

export function applyAgentRulesSettingsPatch(
  current: AgentRulesSettings,
  patch: AgentRulesSettingsPatch,
): AgentRulesSettings {
  const nextOverrides: Record<string, AgentRuleOverride> = { ...current.overrides };
  if (patch.overrides !== undefined) {
    for (const [ruleId, value] of Object.entries(patch.overrides)) {
      if (value === null) {
        delete nextOverrides[ruleId];
      } else {
        const merged: { enabled?: boolean; customText?: string } = {
          ...nextOverrides[ruleId],
          ...(value.enabled !== undefined ? { enabled: value.enabled } : {}),
          ...(value.customText !== undefined ? { customText: value.customText } : {}),
        };
        if (merged.enabled === undefined && merged.customText === undefined) {
          delete nextOverrides[ruleId];
        } else {
          nextOverrides[ruleId] = merged;
        }
      }
    }
  }
  return {
    strictMode: patch.strictMode ?? current.strictMode,
    overrides: nextOverrides,
  };
}
