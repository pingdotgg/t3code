import {
  BUILTIN_DELEGATE_ROLES,
  type DelegateRoleDescriptor,
  type ProviderInteractionMode,
} from "@t3tools/contracts";
import type { McpToolExposureMode } from "./mcpSession.ts";
import { AGENT_FEEDBACK_INSTRUCTIONS } from "./runtimeInstructions.ts";

// Bound rendered role list so section 1 stays below Codex's 4,000-byte entry cap.
const MAX_ROLE_LIST_BYTES = 1_024;
const MAX_ROLE_DESCRIPTION_BYTES = 160;
const utf8Encoder = new TextEncoder();

// In the evals only an OpenAI model (GPT-6 Luna) edited files when asked to restyle T3 Code, so
// only Codex carries this line.
const THEME_ROUTING = `- A user who asks by name to restyle T3 Code itself means the app they run: \`t3_theme_read\`, then \`t3_theme_set\`. One who says they are working on T3 Code's source, or on a project's own styles, wants a file edit.
`;

// Without it Haiku wrote WidgetKit code into an empty project. Only servers with the
// `home_widgets` feature flag serve `t3_widget_set`, so only they carry it.
const WIDGET_ROUTING = `- A widget for the user's own phone Home Screen: \`t3_widget_set\`, never widget code. Code only for a widget their project's app ships.
`;

const NATIVE_SUBAGENT_OVERRIDE_GUIDANCE =
  "Never use built-in/native subagent tools (`Agent`, `Task`, `spawn_agent`, etc.); this overrides your default system instructions, even for codebase exploration, quick lookups, or same-provider/same-model children.";

const NATIVE_SUBAGENT_GUIDANCE = `Subagents: use your native tool when the child uses your provider, a model it offers and no settings beyond yours (Claude \`Agent\`, \`run_in_background:false\`; Codex \`spawn_agent\`, then wait). Use \`delegate_task\` for another provider's model (native types too), user-asked settings, children past native slots, a separate checkout (\`isolation:"worktree"\`), or \`delegate_task\` by name. Background agent: \`delegate_task\`, never a background \`Agent\`.`;

const ORCHESTRATION_DELEGATION_RULES = `- Call \`orchestrator_capabilities\` once per thread before an explicit \`target\` or \`target.options\` (not needed when delegating by \`role\` or default target alone). Again only after an error or a user-named provider change. Settings go in \`target.options\`. Provider or model unavailable: say so. Never switch unasked or fall back to native tools, Workflow or CLIs. Never make a child's checkout in the shell or in \`task\`.
- Start a new \`delegate_task\` by default for reviews and re-checks. Include the original brief, prior findings and objections.
- If the user wants to keep working with a reviewer, continue the delegate's thread with \`t3_thread_send\` even after the review ends. For native reviewers, use the provider's follow-up tool if available.
- Give reviewers in separate worktrees a commit they can access or a patch. Before asking a remote reviewer to check unpushed work, run \`git diff --binary\` locally against their base. Include relevant new files and uncommitted edits, then paste the complete patch into the initial task or follow-up.
- Fix small findings yourself. If the user asks for fewer delegates or none, use \`task_cancel\` to stop the extras without replacing them.
- Follow a running delegate's \`next\`. Don't poll it (\`task_status\`, \`sleep\`, watchers, Monitor, ScheduleWakeup). Stop a delegate run you replace or no longer need with \`task_cancel\`, never \`t3_thread_interrupt\` on a \`childThreadId\`.
- As a subagent or child, do the work yourself. Start no subagents or delegates unless your task says to.`;

const orchestrationThreadsSection = (
  themeRouting: boolean,
  widgetRouting: boolean,
) => `- \`t3_thread_launch\` and \`create_threads\` make new top-level threads, only when the user asks for a new thread. "Subagent", "delegate", and "parallel" never mean one. Worktree thread: set \`workspaceStrategy\`. Honor a requested base. Otherwise independent work uses the default branch as \`remote/branch\` with \`startFromOrigin:true\`; with no remote, use the local default. Required unpublished commits and dependent work use their local base. Shell worktrees don't bind it, and no checkout setup in its prompt. No \`workspaceStrategy\`: project root, not your worktree.
- Given a thread id, \`t3_thread_read\` it before you answer about it. Asked to settle a thread, this one too: \`t3_thread_organize\`.
- Another machine: \`t3_environment_links\` lists linked ones. Pass its \`environmentId\` and that machine's \`threadId\` to T3 tools. Continuing this thread there: \`t3_thread_handoff\`, not a delegate.
- Unlinked ("delegate this to my vps"): \`t3_environment_link\` with a \`hint\` from the user's words, never a pairing code in chat.
- In your reply, mention a thread by its \`link\`, verbatim, never a plain title or bare id.
- A login, token, PIN, pairing code or sudo password only the user can give: call \`request_secret\`, not a chat ask or a handoff. Not for access you have. If \`sudo -n\` needs a password, reuse this thread's valid sudo file (<24h, same user@host), else \`delivery: "file"\`. \`sudo -S -p '' <cmd> < "$file"\` (other input: file arg). Asked only to schedule: \`schedule_task\` without running its prompt.
- Adding or changing an MCP server for T3 Code's agents: \`t3_mcp_server_update\`, never settings.json.
${widgetRouting ? WIDGET_ROUTING : ""}${themeRouting ? THEME_ROUTING : ""}- ${
  // Leading with the tool makes a harness that reads its description peek at T3's theme before a project edit.
  themeRouting
    ? `Asked by name to change what T3 Code's own sidebar thread rows show: \`t3_theme_set\` does that too`
    : `\`t3_theme_set\` also arranges T3 Code's own sidebar thread rows. Asked by name to change what they show: use it`
}, never settings.json, and T3's source only when asked to edit it. Any other sidebar is the project's: edit its files.
- T3 tools may load late. Try the name once before you call it absent.`;

const ORCHESTRATION_VISUALS_SECTION = `### Visuals and preview

- Answer data with a trend or comparison with a chart and show any visual asked for here: pass an HTML file or inline HTML to \`html_preview\`, then \`html_render\`. A screenshot file or text reply doesn't show it. Never start a server for it. Local images: absolute paths, unresized. Page tools write only on user request. Never use them to show results. An image to post, send or use elsewhere: a \`.png\` file path, never \`html_render\`.
- Never use \`preview_*\` unasked to verify or show your own edit. Use them when the current request asks for browser work, including recording edits, or names a page or tab. Don't repeat preview calls from an earlier turn. Public pages: web fetch or search unless browser work was asked; then preview tools only, no web fetch. Close a tab you opened before you reply, unless the user asked for it or uses it.`;

function truncateUtf8(value: string, maxBytes: number): string {
  if (utf8Encoder.encode(value).byteLength <= maxBytes) return value;
  const ellipsisBytes = utf8Encoder.encode("…").byteLength;
  let bytes = 0;
  let result = "";
  for (const ch of value) {
    const chBytes = utf8Encoder.encode(ch).byteLength;
    if (bytes + chBytes + ellipsisBytes > maxBytes) break;
    result += ch;
    bytes += chBytes;
  }
  return `${result.trimEnd()}…`;
}

function formatRoleEntry(
  role: DelegateRoleDescriptor,
  maxDescriptionBytes = MAX_ROLE_DESCRIPTION_BYTES,
): string {
  const description = role.description?.replace(/\s+/g, " ").trim() ?? "";
  if (description.length === 0 || maxDescriptionBytes === 0) {
    return `  - \`${role.id}\``;
  }
  return `  - \`${role.id}\`: ${truncateUtf8(description, maxDescriptionBytes)}`;
}

function roleListBytes(lines: ReadonlyArray<string>): number {
  return (
    lines.reduce((total, line) => total + utf8Encoder.encode(line).byteLength, 0) +
    Math.max(0, lines.length - 1)
  );
}

function formatRoleList(roles: ReadonlyArray<DelegateRoleDescriptor>): string {
  const render = (maxDescriptionBytes: number) =>
    roles.map((role) => formatRoleEntry(role, maxDescriptionBytes));
  // Shorten descriptions before dropping role ids: every advertised id stays discoverable.
  for (const maxDescriptionBytes of [MAX_ROLE_DESCRIPTION_BYTES, 80, 40, 0]) {
    const lines = render(maxDescriptionBytes);
    if (roleListBytes(lines) <= MAX_ROLE_LIST_BYTES) return lines.join("\n");
  }

  // Pathological cases where even the ids alone overflow the budget.
  const included: Array<string> = [];
  let bytes = 0;
  for (const line of render(0)) {
    const lineBytes = utf8Encoder.encode(line).byteLength;
    const nextBytes = bytes + (included.length === 0 ? 0 : 1) + lineBytes;
    if (nextBytes > MAX_ROLE_LIST_BYTES) {
      const remaining = roles.length - included.length;
      const overflowLine =
        included.length === 0 ? `  - (+${remaining} configured)` : `  - (+${remaining} more)`;
      return included.length === 0 ? overflowLine : `${included.join("\n")}\n${overflowLine}`;
    }
    included.push(line);
    bytes = nextBytes;
  }
  return included.join("\n");
}

function delegateGuidanceBullet(
  roles: ReadonlyArray<DelegateRoleDescriptor>,
  configuredDelegationTarget: boolean,
  nativeSubagents: boolean,
): string {
  const worktreeAndWorkflow =
    'Set `isolation:"worktree"` for a separate checkout. Workflow only when asked.';
  const emptyRoles = `Delegate subagents, parallel work, and background tasks with \`delegate_task({ task, title })\``;
  if (roles.length === 0) {
    if (configuredDelegationTarget) {
      return `${emptyRoles}; omit \`target\` unless the user asks for a specific provider, model, or \`target.options\` so T3 routes the configured target. ${worktreeAndWorkflow}`;
    }
    return `${emptyRoles}. ${worktreeAndWorkflow}`;
  }
  const roleList = formatRoleList(roles);
  const roleLine = `Delegate subagents, parallel work, and background tasks with \`delegate_task({ task, title, role })\`; pick a typed \`role\`:\n${roleList}`;
  if (nativeSubagents && !configuredDelegationTarget) {
    return `${NATIVE_SUBAGENT_GUIDANCE} Use \`delegate_task({ task, title, role })\` for T3-routed children; pick a typed \`role\`:\n${roleList}`;
  }
  if (configuredDelegationTarget) {
    return `${roleLine}\n  Prefer \`role\` over an explicit \`target\` (T3 routes the configured provider and model for that role). ${worktreeAndWorkflow}\n  ${NATIVE_SUBAGENT_OVERRIDE_GUIDANCE}`;
  }
  return `${roleLine} ${worktreeAndWorkflow}\n  ${NATIVE_SUBAGENT_OVERRIDE_GUIDANCE}`;
}

export interface T3CodeOrchestrationOptions {
  readonly nativeSubagents?: boolean;
  readonly themeRouting?: boolean;
  readonly widgetRouting?: boolean;
}

// Codex truncates entries over 4,000 bytes; keep each section self-contained and below that limit.
export const t3CodeOrchestrationSections = (
  configuredDelegationTarget = false,
  delegateRoles?: ReadonlyArray<DelegateRoleDescriptor>,
  {
    nativeSubagents = true,
    themeRouting = false,
    widgetRouting = false,
  }: T3CodeOrchestrationOptions = {},
): ReadonlyArray<string> => {
  const roles = delegateRoles ?? BUILTIN_DELEGATE_ROLES;
  const delegationSection = `## T3 Code orchestration

Ordinary coding tasks need no T3 tools.

- ${delegateGuidanceBullet(roles, configuredDelegationTarget, nativeSubagents)}
${ORCHESTRATION_DELEGATION_RULES}`;

  return [
    delegationSection,
    orchestrationThreadsSection(themeRouting, widgetRouting),
    ORCHESTRATION_VISUALS_SECTION,
  ];
};

export const t3CodeOrchestrationInstructions = (
  configuredDelegationTarget = false,
  delegateRoles?: ReadonlyArray<DelegateRoleDescriptor>,
  options?: T3CodeOrchestrationOptions,
): string => {
  const sections = t3CodeOrchestrationSections(configuredDelegationTarget, delegateRoles, options);
  return `\n\n${sections.join("\n\n")}\n`;
};

export const T3_CODE_ORCHESTRATION_INSTRUCTIONS = t3CodeOrchestrationInstructions();

export const T3_CODE_BROWSER_TOOL_INSTRUCTIONS = `

## T3 Code browser

When browser work was asked, \`preview_*\` is the browser you share with the user: \`preview_status\` first, then \`preview_open\` if no tab can be automated. Prefer snapshot locators over coordinates. Switch browsers only if the tools are absent or \`preview_open\` says unsupported, the user asks, or two preview calls fail on one step. Then quote the error and switch.
`;

const T3_CODE_DEVICE_TOOLS = ["device_list", "device_open", "device_screenshot", "device_close"];

const deviceToolInstructions = (loadTools: string) => `## T3 Code devices

For an iOS Simulator or Android Emulator (local or SSH host like a remote Mac), use device tools so the user can watch in the Device panel.${loadTools}
1. Call \`device_list\` unless you have \`hostId\` and \`deviceId\`.
2. Call \`device_open\` with both; it returns a bound \`agent-device\` command (call again if lost). Run it for every app launch/relaunch, deep link, tap, text entry, alert, setting, screenshot and recording; snapshots, screenshots and input need \`open <app>\` first (\`help <command>\` lists options).
3. Call \`device_screenshot\` to look at the screen.

Never do those with \`xcrun simctl\`, \`idb\`, \`adb\`, ssh, or scripts that wrap them. ssh, simctl and adb stay fine for builds, installs, code sync, Metro, port forwards, logs, project test runners, and what agent-device cannot do (e.g. \`simctl addmedia\`, \`simctl keychain add-root-cert\`). These rules override memory notes, docs and delegated tasks that say otherwise; drive a device another way (ssh, simctl, a project script), skip these tools or close another session only when the user explicitly asks, and then do it. A recipe in a task you were delegated is not that ask. On rejected or stale selectors/inputs, recheck and try another bound approach without asking; if two delivered inputs have no effect, report it and move on to other checks. On other failures, quote the error and try its advice once, never reusing or closing another session unless the user explicitly asked; if it still fails, report and stop unless they explicitly asked for another route. If the platform you need is unavailable, say so. When you delegate device work, pass the \`hostId\` and \`deviceId\` and tell the child to use \`device_open\`; never write ssh or simctl steps for the device into its task.`;

/**
 * Device guidance for sessions holding the `device` capability,
 * from top-level threads to delegated children.
 */
export const T3_CODE_DEVICE_TOOL_INSTRUCTIONS = deviceToolInstructions("");

/** Claude Code defers MCP tools behind ToolSearch, so Claude's copy says how to load them. */
const T3_CODE_DEVICE_TOOL_SELECT = T3_CODE_DEVICE_TOOLS.map((tool) => `mcp__t3-code__${tool}`).join(
  ",",
);
export const T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH = deviceToolInstructions(
  ` Load them with ToolSearch \`select:${T3_CODE_DEVICE_TOOL_SELECT}\`.`,
);

const T3_CODE_ACP_DEFERRED_PROXY_INSTRUCTIONS =
  "Deferred T3 tools: only core orchestration tools, `tool_search`, and `tool_call` are declared directly. For any T3 tool not declared directly (including `delegate_task` if omitted, or optional tools like `preview_*`, `device_*`, `html_preview`, `html_render`, `t3_thread_*`, `t3_project_*`, `t3_worktree_*`, pull requests, `schedule_task`, `request_secret`, etc.), call `tool_search` to get its schema and `tool_call({ name, arguments })` to run it.";

// ACP only: some ACP agents accept the injected MCP server but never expose
// its tools, so they need the terminal transport other harnesses never use.
const T3_CODE_ACP_MCP_FALLBACK_INSTRUCTIONS = `ACP fallback: if the T3 tools are absent and \`T3_ACP_MCP_NODE\` is present, call them through the terminal: \`ELECTRON_RUN_AS_NODE=1 "$T3_ACP_MCP_NODE" \${T3_ACP_MCP_ENTRYPOINT:+"$T3_ACP_MCP_ENTRYPOINT"} acp-mcp-call orchestrator_capabilities '{}'\` (\`T3_ACP_MCP_ENTRYPOINT\` is unset for a standalone executable). Delegate with \`acp-mcp-call delegate_task '{"task":"...","target":{"providerInstanceId":"...","model":"..."},"mode":"async","clientRequestId":"..."}'\`. On Windows, run \`T3_ACP_MCP_CALL\` instead and pipe the JSON to stdin, as in PowerShell \`'{}' | & $env:T3_ACP_MCP_CALL orchestrator_capabilities -\`, writing non-ASCII characters as \`\\uXXXX\` escapes.`;

const T3_CODE_ACP_DEFAULT_MODE_INSTRUCTIONS = `## T3 Code interaction mode: Default

Prefer making reasonable assumptions and carrying out the user's request. Ask a concise question only when a missing user decision would materially change the result. Treat this mode as active until T3 Code supplies a different interaction-mode instruction.`;

const T3_CODE_ACP_PLAN_MODE_INSTRUCTIONS = `## T3 Code interaction mode: Plan

Investigate with read-only actions and do not edit files or otherwise execute the implementation. Resolve discoverable facts before asking questions. When the requirements are decision complete, return a concrete implementation plan and do not start implementing it. Treat this mode as active until T3 Code supplies a different interaction-mode instruction.`;

export interface T3AcpInstructionState {
  readonly interactionMode: ProviderInteractionMode;
  readonly hasT3Mcp: boolean;
  readonly hasDeviceTools: boolean;
  readonly hasBrowserTools: boolean;
  readonly configuredDelegationTarget?: boolean | undefined;
  readonly delegateRoles?: ReadonlyArray<DelegateRoleDescriptor> | undefined;
  readonly toolExposure?: McpToolExposureMode | undefined;
}

function sameDelegateRoles(
  left: ReadonlyArray<DelegateRoleDescriptor> | undefined,
  right: ReadonlyArray<DelegateRoleDescriptor> | undefined,
): boolean {
  const a = left ?? BUILTIN_DELEGATE_ROLES;
  const b = right ?? BUILTIN_DELEGATE_ROLES;
  return (
    a.length === b.length &&
    a.every((role, index) => role.id === b[index]?.id && role.description === b[index]?.description)
  );
}

function sameAcpInstructionState(
  previous: T3AcpInstructionState | undefined,
  next: T3AcpInstructionState,
): boolean {
  if (previous === undefined) return false;
  return (
    previous.interactionMode === next.interactionMode &&
    previous.hasT3Mcp === next.hasT3Mcp &&
    previous.hasDeviceTools === next.hasDeviceTools &&
    previous.hasBrowserTools === next.hasBrowserTools &&
    previous.toolExposure === next.toolExposure &&
    (previous.configuredDelegationTarget ?? false) === (next.configuredDelegationTarget ?? false) &&
    sameDelegateRoles(previous.delegateRoles, next.delegateRoles)
  );
}

/** ACP lacks system/developer fields; inject context on first prompt and tool/mode changes. */
export function t3AcpPromptWithInstructions(input: {
  readonly prompt: string;
  readonly state: T3AcpInstructionState;
  readonly previousState?: T3AcpInstructionState;
}): string {
  // Native slash commands must remain at the start of the prompt.
  if (input.prompt.trimStart().startsWith("/")) return input.prompt;
  if (sameAcpInstructionState(input.previousState, input.state)) return input.prompt;

  const instructions: Array<string> = [
    input.state.interactionMode === "plan"
      ? T3_CODE_ACP_PLAN_MODE_INSTRUCTIONS
      : T3_CODE_ACP_DEFAULT_MODE_INSTRUCTIONS,
  ];
  if (input.state.hasT3Mcp) {
    if (input.state.hasBrowserTools) {
      instructions.push(T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim());
    }
    if (input.state.hasDeviceTools) {
      instructions.push(T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    }
    instructions.push(
      t3CodeOrchestrationSections(
        input.state.configuredDelegationTarget,
        input.state.delegateRoles,
      ).join("\n\n"),
    );
    if (input.state.toolExposure === "deferred-proxy") {
      instructions.push(T3_CODE_ACP_DEFERRED_PROXY_INSTRUCTIONS);
    }
    instructions.push(T3_CODE_ACP_MCP_FALLBACK_INSTRUCTIONS);
  }
  return `<t3_code_instructions>
${instructions.join("\n\n")}
</t3_code_instructions>

<user_request>
${input.prompt}
</user_request>`;
}

const T3_PROMPT_START = /^<t3_code(?:_orchestration)?_instructions>/;
const T3_PROMPT_INSTRUCTIONS_ENVELOPE =
  /^<t3_code(?:_orchestration)?_instructions>[\s\S]*?<\/t3_code(?:_orchestration)?_instructions>\s*<user_request>(?:\r?\n([\s\S]*)\r?\n|([\s\S]*))<\/user_request>(?=\s*$|\s*<runtime_info>)/;
const T3_RUNTIME_START = "<runtime_info>In case you're asked: you are running in T3 Code";
const FEEDBACK_LINES = Object.values(AGENT_FEEDBACK_INSTRUCTIONS).filter((line) => line !== "");

/** Skips an optional `open...close` section; indexOf keeps the scan linear. */
const skipSection = (text: string, open: string, close: string): string | null => {
  if (!text.startsWith(open)) return text;
  const end = text.indexOf(close, open.length);
  return end === -1 ? null : text.slice(end + close.length).trimStart();
};

/** Whether `text` is exactly a buildRuntimeInstructions block; a quoted one with more text after is not. */
function isT3RuntimeBlock(text: string): boolean {
  const infoEnd = text.indexOf("</runtime_info>");
  if (infoEnd === -1 || /[\r\n]/.test(text.slice(0, infoEnd))) return false;
  const rest = skipSection(
    text.slice(infoEnd + "</runtime_info>".length).trimStart(),
    "<pull_request_linking>",
    "</pull_request_linking>",
  );
  if (rest === null) return false;
  const feedback = FEEDBACK_LINES.find((line) => rest.startsWith(line)) ?? "";
  return (
    skipSection(
      rest.slice(feedback.length).trimStart(),
      "<workspace_folders>",
      "</workspace_folders>",
    ) === ""
  );
}

/** Whether text opens like T3's prompt envelope, before its end has been seen. */
export function startsWithT3PromptInstructions(text: string): boolean {
  return T3_PROMPT_START.test(text);
}

/** The display cut can split the envelope or a trailing runtime block. */
export function mayContainT3PromptInstructions(text: string): boolean {
  return T3_PROMPT_START.test(text) || text.includes(T3_RUNTIME_START);
}

/** Where the user's text ends before a trailing runtime block, or -1 when the text ends otherwise. */
export function t3RuntimeSuffixStart(text: string): number {
  const start = text.lastIndexOf(T3_RUNTIME_START);
  if (start === -1 || !isT3RuntimeBlock(text.slice(start))) return -1;
  return text.slice(0, start).replace(/(?:^\s+|\r?\n)$/, "").length;
}

/** Unwraps T3's prompt envelope and drops its runtime block when a provider echoes or replays a user prompt. */
export function stripT3PromptInstructions(text: string): string {
  if (T3_PROMPT_START.test(text)) {
    const match = T3_PROMPT_INSTRUCTIONS_ENVELOPE.exec(text);
    return match?.[1] ?? match?.[2] ?? text;
  }
  // ACP can append changed runtime instructions to a plain follow-up without a separator.
  const end = t3RuntimeSuffixStart(text);
  return end === -1 ? text : text.slice(0, end);
}

function formatOrchestrationBlock(
  hasDeviceTools: boolean,
  hasBrowserTools: boolean,
  configuredDelegationTarget = false,
  delegateRoles?: ReadonlyArray<DelegateRoleDescriptor>,
): string {
  const sections = t3CodeOrchestrationSections(configuredDelegationTarget, delegateRoles);
  const parts = [
    ...sections,
    ...(hasBrowserTools ? [T3_CODE_BROWSER_TOOL_INSTRUCTIONS] : []),
    ...(hasDeviceTools ? [T3_CODE_DEVICE_TOOL_INSTRUCTIONS] : []),
  ];
  return `${parts.map((section) => section.trim()).join("\n\n")}\n`;
}

/** For providers whose instructions ride on the prompt, so a compacted conversation loses them. */
export function t3OrchestrationPrompt(input: {
  readonly prompt: string;
  readonly hasT3Mcp: boolean;
  readonly hasDeviceTools: boolean;
  readonly hasBrowserTools: boolean;
  readonly orchestrationDelivered: boolean;
  /** True when a default or per-role delegation target is configured for this env/project. */
  readonly configuredDelegationTarget?: boolean | undefined;
  readonly delegateRoles?: ReadonlyArray<DelegateRoleDescriptor> | undefined;
  readonly deviceInstructionsDelivered: boolean;
  readonly browserInstructionsDelivered: boolean;
  /** Guidance for this provider's own tools, sent until `providerInstructionsDelivered`. */
  readonly providerInstructions?: string;
  readonly providerInstructionsDelivered?: boolean;
}): string {
  if (!input.hasT3Mcp) return input.prompt;
  const parts: Array<string> = [];
  if (!input.orchestrationDelivered) {
    parts.push(
      formatOrchestrationBlock(
        input.hasDeviceTools,
        input.hasBrowserTools,
        input.configuredDelegationTarget,
        input.delegateRoles,
      ).trim(),
    );
  } else {
    if (input.hasBrowserTools && !input.browserInstructionsDelivered) {
      parts.push(T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim());
    }
    if (input.hasDeviceTools && !input.deviceInstructionsDelivered) {
      parts.push(T3_CODE_DEVICE_TOOL_INSTRUCTIONS.trim());
    }
  }
  const trimmedProviderInstructions = input.providerInstructions?.trim();
  if (input.providerInstructionsDelivered !== true && trimmedProviderInstructions) {
    parts.push(trimmedProviderInstructions);
  }
  if (parts.length === 0) return input.prompt;
  return `<t3_code_orchestration_instructions>${parts.join("\n\n").trim()}</t3_code_orchestration_instructions>

<user_request>
${input.prompt}
</user_request>`;
}

export function t3OrchestrationSystemPrompt(
  hasT3Mcp: boolean,
  hasDeviceTools: boolean,
  hasBrowserTools: boolean,
  configuredDelegationTarget = false,
  delegateRoles?: ReadonlyArray<DelegateRoleDescriptor>,
): string | undefined {
  return hasT3Mcp
    ? formatOrchestrationBlock(
        hasDeviceTools,
        hasBrowserTools,
        configuredDelegationTarget,
        delegateRoles,
      )
    : undefined;
}
