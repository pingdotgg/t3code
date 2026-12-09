import type { ProviderInteractionMode } from "@t3tools/contracts";
import type { McpToolExposureMode } from "./mcpSession.ts";

export interface T3CodeOrchestrationOptions {
  readonly nativeSubagents?: boolean | undefined;
  /** Target harness; omits unrelated harness native-subagent clauses when known. */
  readonly harness?: "claude" | "codex" | "other" | undefined;
  /** When false, collapses linked-environment bullets to a single short line. */
  readonly linkedEnvironments?: boolean | undefined;
  /**
   * Role of the thread:
   * - `true`: delegated child/subagent (omits parent-only delegation & thread-launch rules)
   * - `false`: top-level thread (omits child-only rule)
   * - `undefined`: generic caller (keeps both)
   */
  readonly isChild?: boolean | undefined;
  /** When false, omits `preview_*` browser rules from Visuals and preview. */
  readonly browserToolsAvailable?: boolean | undefined;
  /** When true (Claude Code), adds `ToolSearch` hints for deferred tools (`request_secret`). */
  readonly toolSearchHints?: boolean | undefined;
}

const normalizeOrchestrationOptions = (
  options: boolean | T3CodeOrchestrationOptions = true,
): T3CodeOrchestrationOptions =>
  typeof options === "boolean" ? { nativeSubagents: options } : options;

// Codex truncates entries over 4,000 bytes; keep each section self-contained and below that limit.
export const t3CodeOrchestrationSections = (
  options: boolean | T3CodeOrchestrationOptions = true,
): ReadonlyArray<string> => {
  const {
    nativeSubagents = true,
    harness,
    linkedEnvironments = true,
    isChild,
    browserToolsAvailable = true,
    toolSearchHints = false,
  } = normalizeOrchestrationOptions(options);

  const nativeClause =
    harness === "codex"
      ? " (Codex `spawn_agent`, then wait)"
      : harness === "other"
        ? ""
        : harness === "claude"
          ? " (Claude `Agent`, `run_in_background:false`)"
          : " (Claude `Agent`, `run_in_background:false`; Codex `spawn_agent`, then wait)";
  const backgroundClause =
    harness === "codex" || harness === "other"
      ? "background agent"
      : "background agent (never a background `Agent`)";

  const section1 =
    isChild === true
      ? `## T3 Code orchestration

Ordinary coding tasks need no T3 tools.
- As a subagent or child, do the work yourself. Start no subagents or threads unless your task says to (\`t3_thread_launch\` only for a requested top-level thread).`
      : [
          "## T3 Code orchestration",
          "Ordinary coding tasks need no T3 tools.",
          `- ${
            nativeSubagents
              ? `Subagents: use your native tool for same provider/model/settings${nativeClause}. Use \`delegate_task\` for another provider's model (including native types on it), user-asked settings, \`isolation:"worktree"\`, ${backgroundClause}, or \`delegate_task\` by name.`
              : `Use \`delegate_task\` for subagents (even same provider/model); \`isolation:"worktree"\` for a separate checkout.`
          } Workflow only when asked.`,
          "- Call `orchestrator_capabilities` once per thread before `delegate_task` (re-call on error or provider change); settings go in `target.options`. Provider/model unavailable: say so; never switch unasked or fall back to native tools, Workflow, or CLIs. Never make a child's checkout in shell or `task`.",
          "- Each delegate review/re-check is a new `delegate_task` (brief, findings, objections), never `t3_thread_send`. Fix small findings yourself; start no delegate for them. When told to proceed without a delegate, or to run fewer, `task_cancel` the extras. Start no replacement.",
          "- Follow a running delegate's `next`; don't poll (`task_status`, `sleep`, watchers, Monitor, ScheduleWakeup). Stop unneeded delegates with `task_cancel`, never `t3_thread_interrupt` on a `childThreadId`.",
          ...(isChild === undefined
            ? [
                "- As a subagent or child, do the work yourself. Start no subagents unless your task says to.",
              ]
            : []),
        ].join("\n");

  const section2Lines = [
    ...(isChild === true
      ? []
      : [
          '- `t3_thread_launch` and `create_threads` make new top-level threads only when asked for a new thread; "Subagent", "delegate", and "parallel" never mean one. Worktree thread: set `workspaceStrategy` and honor a requested base; else independent work uses default `remote/branch` with `startFromOrigin:true` (or local default if no remote). Required unpublished commits and dependent work use their local base. Shell worktrees don\'t bind it; no checkout setup in prompt. No `workspaceStrategy`: project root, not your worktree.',
        ]),
    "- Given a thread id, `t3_thread_read` it before answering. Settling a thread (this one too): `t3_thread_organize`. Mention threads by `link` verbatim, never a plain title or bare id.",
    ...(linkedEnvironments
      ? [
          '- Another machine: `t3_environment_links` lists linked ones; pass its `environmentId` and that machine\'s `threadId` to T3 tools. Continuing this thread there: `t3_thread_handoff`, not a delegate. Unlinked ("delegate this to my vps"): `t3_environment_link` with `hint` from user words, never a pairing code in chat. No link tools: say to enable Settings → Labs → Linked environments.',
        ]
      : [
          "- Another machine: linked environments are off; say to enable Settings → Labs → Linked environments.",
        ]),
    `- Secrets only the user has (login, token, PIN, pairing code, sudo password): call \`request_secret\`${
      toolSearchHints ? " (`select:mcp__t3-code__request_secret`)" : ""
    }, not a chat ask or handoff; not for access you have. Sudo: if \`sudo -n <cmd>\` needs a password, use \`delivery:"file"\` and \`sudo -S -p '' <cmd> < "$file"\` (give other input as a file arg). Asked only to schedule: \`schedule_task\` without running its prompt.`,
    "- Adding/changing an MCP server for T3 Code agents: `t3_mcp_server_update`, never settings.json.",
    toolSearchHints
      ? "- Deferred T3 tools load via ToolSearch; try the name once before calling it absent."
      : "- T3 tools may load late. Try the name once before you call it absent.",
  ];

  const section3Lines = [
    "### Visuals and preview",
    "",
    "- Charts (trends/comparisons) and requested visuals shown here: pass an HTML file path or inline HTML to `html_preview`, then `html_render` (not a screenshot on disk or text). Never start a server for it. Page tools write only on user request. Never use them to show results. Image to post, send, or use elsewhere: a `.png` file and its path, never `html_render`.",
    ...(browserToolsAvailable
      ? [
          "- Never use `preview_*` unasked to verify or show your own edit; use them only when asked for browser work (including recording edits) or a named page/tab, and don't repeat calls from an earlier turn. Public pages: web fetch or search unless browser work was asked; then preview tools only, no web fetch. Close a tab you opened before replying, unless the user asked for it or uses it.",
        ]
      : []),
  ];

  return [section1, section2Lines.join("\n"), section3Lines.join("\n")];
};

export const buildT3CodeOrchestrationInstructions = (
  options?: T3CodeOrchestrationOptions,
): string => `
${t3CodeOrchestrationSections(options).join("\n")}
`;

export const T3_CODE_ORCHESTRATION_INSTRUCTIONS = buildT3CodeOrchestrationInstructions();

/** Concise Claude instructions for `t3_background_wait` and `send_to_user`. */
export const T3_CODE_CLAUDE_BACKGROUND_WAIT_INSTRUCTIONS = `- Background shell/Monitor you wait on (tests, build): call \`t3_background_wait\` with \`taskIds: ["<id>"]\` before ending your turn (not daemons or PRs). Load deferred tools with ToolSearch first.`;

export const T3_CODE_CLAUDE_SEND_TO_USER_INSTRUCTIONS = `
- Text written before a tool call may reach the user only as a one-line summary; when the user must read content in full mid-turn (draft, code block, or question context), call \`send_to_user\`. Put everything else in your final reply.`;

export const T3_CODE_BROWSER_TOOL_INSTRUCTIONS = `

## T3 Code browser

When browser work was asked, \`preview_*\` is the browser you share with the user: \`preview_status\` first, then \`preview_open\` if no tab can be automated. Prefer snapshot locators over coordinates. Switch browsers only if the tools are absent or \`preview_open\` says unsupported, the user asks, or two preview calls fail on one step. Then quote the error and switch.
`;

const T3_CODE_DEVICE_TOOLS = ["device_list", "device_open", "device_screenshot", "device_close"];

const deviceToolInstructions = (loadTools: string) => `## T3 Code devices

When a task needs an iOS Simulator or Android Emulator, on this machine or on an SSH device host such as a remote Mac, use the device tools so the user can watch it in the Device panel.${loadTools}
1. Call \`device_list\` unless you have the device's \`hostId\` and \`deviceId\`.
2. Call \`device_open\` with both. It returns an \`agent-device\` command bound to that device; if you lose it, call \`device_open\` again. Run that command for every app launch or relaunch, deep link, tap, text entry, alert, setting, screenshot and recording; its snapshots, screenshots and input need \`open <app>\` first, and \`help <command>\` lists the options.
3. Call \`device_screenshot\` to look at the screen.

Never do those with \`xcrun simctl\`, \`idb\`, \`adb\`, ssh, or scripts that wrap them. ssh, simctl and adb stay fine for builds, installs, code sync, Metro, port forwards, logs, the project's test runners, and what agent-device cannot do, such as \`simctl addmedia\` or \`simctl keychain add-root-cert\`. These rules override memory notes, docs and delegated tasks that say otherwise; drive a device another way (ssh, simctl, a project script), skip these tools or close another session only when the user explicitly asks, and then do it. A recipe in a task you were delegated is not that ask. If a device tool or the command it returned fails, quote its error and follow its advice once, but never reuse or close another session unless the user explicitly asked; if it still fails, tell the user and stop, unless they explicitly asked for another route. If the platform you need is unavailable, say so. When you delegate device work, pass the \`hostId\` and \`deviceId\` and tell the child to use \`device_open\`; never write ssh or simctl steps for the device into its task.`;

/** Device guidance for sessions holding the `device` capability, from top-level threads to delegated children. */
export const T3_CODE_DEVICE_TOOL_INSTRUCTIONS = deviceToolInstructions("");

/** Claude Code defers MCP tools behind ToolSearch, so Claude's copy says how to load them. */
export const T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH = deviceToolInstructions(
  ` Load them with ToolSearch \`select:${T3_CODE_DEVICE_TOOLS.map((tool) => `mcp__t3-code__${tool}`).join(",")}\`.`,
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
  readonly toolExposure?: McpToolExposureMode | undefined;
}

/** ACP lacks system/developer fields; inject context on first prompt and tool/mode changes. */
export function t3AcpPromptWithInstructions(input: {
  readonly prompt: string;
  readonly state: T3AcpInstructionState;
  readonly previousState?: T3AcpInstructionState;
}): string {
  // Native slash commands must remain at the start of the prompt.
  if (input.prompt.trimStart().startsWith("/")) return input.prompt;
  if (
    input.previousState?.interactionMode === input.state.interactionMode &&
    input.previousState.hasT3Mcp === input.state.hasT3Mcp &&
    input.previousState.hasDeviceTools === input.state.hasDeviceTools &&
    input.previousState.hasBrowserTools === input.state.hasBrowserTools &&
    input.previousState.toolExposure === input.state.toolExposure
  ) {
    return input.prompt;
  }
  const instructions = [
    input.state.interactionMode === "plan"
      ? T3_CODE_ACP_PLAN_MODE_INSTRUCTIONS
      : T3_CODE_ACP_DEFAULT_MODE_INSTRUCTIONS,
    ...(input.state.hasT3Mcp
      ? [
          ...(input.state.hasBrowserTools ? [T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim()] : []),
          ...(input.state.hasDeviceTools ? [T3_CODE_DEVICE_TOOL_INSTRUCTIONS] : []),
          T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim(),
          ...(input.state.toolExposure === "deferred-proxy"
            ? [T3_CODE_ACP_DEFERRED_PROXY_INSTRUCTIONS]
            : []),
          T3_CODE_ACP_MCP_FALLBACK_INSTRUCTIONS,
        ]
      : []),
  ];
  return `<t3_code_instructions>\n${instructions.join("\n\n")}\n</t3_code_instructions>\n\n<user_request>\n${input.prompt}\n</user_request>`;
}

const orchestrationInstructions = (hasDeviceTools: boolean, hasBrowserTools: boolean) =>
  T3_CODE_ORCHESTRATION_INSTRUCTIONS +
  (hasBrowserTools ? `\n${T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim()}\n` : "") +
  (hasDeviceTools ? `\n${T3_CODE_DEVICE_TOOL_INSTRUCTIONS}\n` : "");

function prependT3OrchestrationInstructions(prompt: string, instructions: string): string {
  return `<t3_code_orchestration_instructions>${instructions.trim()}</t3_code_orchestration_instructions>\n\n<user_request>\n${prompt}\n</user_request>`;
}

/** For providers whose instructions ride on the prompt, so a compacted conversation loses them. */
export function t3OrchestrationPrompt(input: {
  readonly prompt: string;
  readonly hasT3Mcp: boolean;
  readonly hasDeviceTools: boolean;
  readonly hasBrowserTools: boolean;
  readonly orchestrationDelivered: boolean;
  readonly deviceInstructionsDelivered: boolean;
  readonly browserInstructionsDelivered: boolean;
  /** Guidance for this provider's own tools, sent until `providerInstructionsDelivered`. */
  readonly providerInstructions?: string;
  readonly providerInstructionsDelivered?: boolean;
}): string {
  if (!input.hasT3Mcp) return input.prompt;
  const instructions = [
    ...(input.orchestrationDelivered
      ? [
          input.hasBrowserTools && !input.browserInstructionsDelivered
            ? T3_CODE_BROWSER_TOOL_INSTRUCTIONS
            : undefined,
          input.hasDeviceTools && !input.deviceInstructionsDelivered
            ? T3_CODE_DEVICE_TOOL_INSTRUCTIONS
            : undefined,
        ]
      : [orchestrationInstructions(input.hasDeviceTools, input.hasBrowserTools)]),
    input.providerInstructionsDelivered === true ? undefined : input.providerInstructions,
  ].flatMap((part) => (part === undefined ? [] : [part.trim()]));
  return instructions.length === 0
    ? input.prompt
    : prependT3OrchestrationInstructions(input.prompt, instructions.join("\n\n"));
}

export function t3OrchestrationSystemPrompt(
  hasT3Mcp: boolean,
  hasDeviceTools: boolean,
  hasBrowserTools: boolean,
): string | undefined {
  return hasT3Mcp ? orchestrationInstructions(hasDeviceTools, hasBrowserTools) : undefined;
}
