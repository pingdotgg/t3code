// oxlint-disable-next-line effecttsgo/node-builtin-import -- prompts are wrapped synchronously; Crypto.digest is effectful.
import * as NodeCrypto from "node:crypto";
import type { ProviderInteractionMode } from "@dume/contracts/providerPolicy";
import type { McpToolExposureMode } from "./mcpSession.ts";

// In the evals only an OpenAI model (GPT-6 Luna) edited files when asked to restyle Dum-E, so
// only Codex carries this line.
const THEME_ROUTING = `- A user who asks by name to restyle Dum-E itself means the app they run: \`dume_theme_read\`, then \`dume_theme_set\`. One who says they are working on Dum-E's source, or on a project's own styles, wants a file edit.
`;

export interface DumeOrchestrationOptions {
  readonly themeRouting?: boolean;
}

// Codex truncates entries over 4,000 bytes; keep each section self-contained and below that limit.
export const dumeOrchestrationSections = (
  nativeSubagents = true,
  { themeRouting = false }: DumeOrchestrationOptions = {},
): ReadonlyArray<string> => [
  `## Dum-E orchestration

Ordinary coding tasks need no Dum-E tools.

- ${
    nativeSubagents
      ? `Subagents: use your native tool for a child on your provider, a model it offers and no settings beyond yours (Claude \`Agent\`, \`run_in_background:false\`; Codex \`spawn_agent\`, then wait). Use \`delegate_task\` for another provider's model (native types too), user-asked settings, children past native slots, a separate checkout (\`isolation:"worktree"\`), or when named. Background agent: \`delegate_task\`, never a background \`Agent\`. Send async \`delegate_task\`s before any blocking \`Agent\`.`
      : `Use \`delegate_task\` for subagents, including when the child uses your provider and model. Set \`isolation:"worktree"\` for a separate checkout.`
  } Workflow only when asked.
- Call \`orchestrator_capabilities\` once per thread, before the first \`delegate_task\`. Again only after an error or a user-named provider change. Settings go in \`target.options\`. Provider or model unavailable: say so. Never switch unasked or fall back to native tools, Workflow or CLIs. Never make a child's checkout in the shell or in \`task\`.
- Reviews and re-checks: a new \`delegate_task\` by default, with original brief, prior findings and objections.
- User wants to keep working with a reviewer: \`dume_thread_send\` to the delegate's thread even after it ends. Native: the provider's follow-up tool, if any.
- Give reviewers in separate worktrees a reachable commit or patch. Remote review of unpushed work: paste the complete local \`git diff --binary\` against their base into the task or follow-up, plus new files and uncommitted edits.
- Fix small findings yourself. Asked for fewer delegates or none: \`task_cancel\` the extras, no replacements.
- Follow a running delegate's \`next\`. Don't poll it (\`task_status\`, \`sleep\`, watchers, Monitor, ScheduleWakeup). Stop a delegate you replace or no longer need with \`task_cancel\`, never \`dume_thread_interrupt\` on a \`childThreadId\`.
- Subagent or child: do the work yourself. No subagents unless your task says to.`,
  `- \`dume_thread_launch\` and \`create_threads\` make new top-level threads, only when the user asks for one. "Subagent", "delegate", and "parallel" never mean one. Worktree thread: set \`workspaceStrategy\` (without it: project root). Base: as asked; dependent or unpublished work: its local branch; else the default branch as \`remote/branch\` with \`startFromOrigin:true\`, or the local one with no remote. No setup in its prompt.
- "Create a new worktree and do X there" moves this thread: \`dume_worktree_handoff\`, not \`git worktree add\` (only if already in one or for an extra checkout).
- Given a thread id, \`dume_thread_read\` it before you answer about it. To look back past a compaction, \`dume_thread_read\` this thread (id: \`dume_thread_list\`), never a transcript file, even if the summary names it. To settle a thread, this one too: \`dume_thread_organize\`.
- Another machine: \`dume_environment_links\` lists linked ones. Pass its \`environmentId\` and that machine's \`threadId\` to Dum-E tools. Continuing this thread there: \`dume_thread_handoff\`, not a delegate.
- Unlinked ("delegate this to my vps"): \`dume_environment_link\` with a \`hint\` from the user's words, never a pairing code in chat.
- Link threads with \`[title](link)\` for bare URIs. Copy formatted links verbatim.
- A login, token, PIN, pairing code or sudo password only the user can give: call \`request_secret\`, not a chat ask or a handoff. Not for access you have. If \`sudo -n\` needs a password, reuse this thread's valid sudo file (<24h, same user@host), else \`delivery: "file"\`. \`sudo -S -p '' <cmd> < "$file"\` (other input: file arg). Asked only to schedule: \`schedule_task\` without running its prompt.
- Adding or changing an MCP server for Dum-E's agents: \`dume_mcp_server_update\`, never settings.json.
${themeRouting ? THEME_ROUTING : ""}- ${
    // Leading with the tool makes a harness that reads its description peek at Dum-E's theme before a project edit.
    themeRouting
      ? `Asked by name to change what Dum-E's own sidebar thread rows show: \`dume_theme_set\` does that too`
      : `\`dume_theme_set\` also arranges Dum-E's own sidebar thread rows. Asked by name to change what they show: use it`
  }, never settings.json, and Dum-E's source only when asked to edit it. Any other sidebar is the project's: edit its files.
- Dum-E tools may load late. Try the name once before calling it absent.`,
  `### Visuals and preview

- Answer data with a trend or comparison with a chart and show any visual asked for here: pass an HTML file or inline HTML to \`html_preview\`, then \`html_render\`. A screenshot file or text reply doesn't show it. Never start a server for it. Local images: absolute paths, unresized. Page tools write only on user request. Never use them to show results. An image to post, send or use elsewhere: a \`.png\` file path, never \`html_render\`.
- Never use \`preview_*\` unasked to verify or show your own edit. Use them when the current request asks for browser work, including recording edits, or names a page or tab. Don't repeat preview calls from an earlier turn. Public pages: web fetch or search unless browser work was asked; then preview tools only, no web fetch. Close a tab you opened before you reply, unless the user asked for it or uses it.`,
];

export const dumeOrchestrationInstructions = (options: DumeOrchestrationOptions = {}) => `

${dumeOrchestrationSections(true, options).join("\n\n")}
`;

export const DUME_CODE_ORCHESTRATION_INSTRUCTIONS = dumeOrchestrationInstructions();

export const DUME_CODE_BROWSER_TOOL_INSTRUCTIONS = `

## Dum-E browser

When browser work was asked, \`preview_*\` is the browser you share with the user: \`preview_status\` first, then \`preview_open\` if no tab can be automated. Prefer snapshot locators over coordinates. Switch browsers only if the tools are absent or \`preview_open\` says unsupported, the user asks, or two preview calls fail on one step. Then quote the error and switch.
`;

const DUME_CODE_ACP_DEFERRED_PROXY_INSTRUCTIONS =
  "Deferred Dum-E tools: only core orchestration tools, `tool_search`, and `tool_call` are declared directly. For any Dum-E tool not declared directly (including `delegate_task` if omitted, or optional tools like `preview_*`, `html_preview`, `html_render`, `dume_thread_*`, `dume_project_*`, `dume_worktree_*`, pull requests, `schedule_task`, `request_secret`, etc.), call `tool_search` to get its schema and `tool_call({ name, arguments })` to run it.";

// ACP only: some ACP agents accept the injected MCP server but never expose
// its tools, so they need the terminal transport other harnesses never use.
const DUME_CODE_ACP_MCP_FALLBACK_INSTRUCTIONS = `ACP fallback: if the Dum-E tools are absent and \`DUME_ACP_MCP_NODE\` is present, call them through the terminal: \`ELECTRON_RUN_AS_NODE=1 "$DUME_ACP_MCP_NODE" \${DUME_ACP_MCP_ENTRYPOINT:+"$DUME_ACP_MCP_ENTRYPOINT"} acp-mcp-call orchestrator_capabilities '{}'\` (\`DUME_ACP_MCP_ENTRYPOINT\` is unset for a standalone executable). Delegate with \`acp-mcp-call delegate_task '{"task":"...","target":{"providerInstanceId":"...","model":"..."},"mode":"async","clientRequestId":"..."}'\`. On Windows, run \`DUME_ACP_MCP_CALL\` instead and pipe the JSON to stdin, as in PowerShell \`'{}' | & $env:DUME_ACP_MCP_CALL orchestrator_capabilities -\`, writing non-ASCII characters as \`\\uXXXX\` escapes.`;

const DUME_CODE_ACP_DEFAULT_MODE_INSTRUCTIONS = `## Dum-E interaction mode: Default

Prefer making reasonable assumptions and carrying out the user's request. Ask a concise question only when a missing user decision would materially change the result. Treat this mode as active until Dum-E supplies a different interaction-mode instruction.`;

const DUME_CODE_ACP_PLAN_MODE_INSTRUCTIONS = `## Dum-E interaction mode: Plan

Investigate with read-only actions and do not edit files or otherwise execute the implementation. Resolve discoverable facts before asking questions. When the requirements are decision complete, return a concrete implementation plan and do not start implementing it. Treat this mode as active until Dum-E supplies a different interaction-mode instruction.`;

export interface DumeAcpInstructionState {
  readonly interactionMode: ProviderInteractionMode;
  readonly hasDumeMcp: boolean;
  readonly hasBrowserTools: boolean;
  readonly toolExposure?: McpToolExposureMode | undefined;
}

export function dumeAcpInstructions(state: DumeAcpInstructionState): string {
  return [
    state.interactionMode === "plan"
      ? DUME_CODE_ACP_PLAN_MODE_INSTRUCTIONS
      : DUME_CODE_ACP_DEFAULT_MODE_INSTRUCTIONS,
    ...(state.hasDumeMcp
      ? [
          ...(state.hasBrowserTools ? [DUME_CODE_BROWSER_TOOL_INSTRUCTIONS.trim()] : []),
          DUME_CODE_ORCHESTRATION_INSTRUCTIONS.trim(),
          ...(state.toolExposure === "deferred-proxy"
            ? [DUME_CODE_ACP_DEFERRED_PROXY_INSTRUCTIONS]
            : []),
          DUME_CODE_ACP_MCP_FALLBACK_INSTRUCTIONS,
        ]
      : []),
  ].join("\n\n");
}

const DUME_REQUEST_OPEN = "<user_request>\n";
const DUME_REQUEST_CLOSE = "\n</user_request>\n\n<dume_instructions>\n";
const DUME_INSTRUCTIONS_CLOSE = "\n</dume_instructions>";

/**
 * Ends the guidance with its digest. Replay can then tell Dum-E's block from one a user pasted and
 * edited, also after an update changes the guidance.
 */
const signed = (guidance: string) =>
  `${guidance}\n\n[Dum-E ${NodeCrypto.createHash("sha256").update(guidance).digest("hex").slice(0, 16)}]`;

/**
 * ACP lacks system/developer fields; inject context on first prompt and tool/mode changes.
 * The request goes first: Antigravity's compaction keeps only the start of each user message.
 */
export function dumeAcpPromptWithInstructions(input: {
  readonly prompt: string;
  readonly state: DumeAcpInstructionState;
  readonly previousState?: DumeAcpInstructionState;
}): string {
  if (
    input.previousState?.interactionMode === input.state.interactionMode &&
    input.previousState.hasDumeMcp === input.state.hasDumeMcp &&
    input.previousState.hasBrowserTools === input.state.hasBrowserTools &&
    input.previousState.toolExposure === input.state.toolExposure
  ) {
    return input.prompt;
  }
  return `${DUME_REQUEST_OPEN}${input.prompt}${DUME_REQUEST_CLOSE}${signed(dumeAcpInstructions(input.state))}${DUME_INSTRUCTIONS_CLOSE}`;
}

const DUME_PROMPT_START = /^<(?:user_request|dume(?:_orchestration)?_instructions)>/;
// Instructions-first: Cursor's envelope, and ACP conversations from before the request went first.
const DUME_PROMPT_INSTRUCTIONS_ENVELOPE =
  /^<dume(?:_orchestration)?_instructions>[\s\S]*?<\/dume(?:_orchestration)?_instructions>\s*<user_request>(?:\r?\n([\s\S]*)\r?\n|([\s\S]*))<\/user_request>(?=\s*$|\s*<runtime_info>)/d;
const DUME_RUNTIME_START = "<runtime_info>In case you're asked: you are running in Dum-E";

/** Skips an optional `open...close` section; indexOf keeps the scan linear. */
const skipSection = (text: string, open: string, close: string): string | null => {
  if (!text.startsWith(open)) return text;
  const end = text.indexOf(close, open.length);
  return end === -1 ? null : text.slice(end + close.length).trimStart();
};

/** Whether `text` is exactly a buildRuntimeInstructions block; a quoted one with more text after is not. */
function isDumeRuntimeBlock(text: string): boolean {
  if (!text.startsWith(DUME_RUNTIME_START)) return false;
  const infoEnd = text.indexOf("</runtime_info>");
  if (infoEnd === -1 || /[\r\n]/.test(text.slice(0, infoEnd))) return false;
  const rest = skipSection(
    text.slice(infoEnd + "</runtime_info>".length).trimStart(),
    "<pull_request_linking>",
    "</pull_request_linking>",
  );
  if (rest === null) return false;
  return skipSection(rest, "<workspace_folders>", "</workspace_folders>") === "";
}

/** The request in Dum-E's request-first envelope; the last close wins because a request can quote an envelope. */
function requestFirstRange(text: string): readonly [start: number, end: number] | undefined {
  if (!text.startsWith(DUME_REQUEST_OPEN)) return undefined;
  const end = text.lastIndexOf(DUME_REQUEST_CLOSE);
  if (end < DUME_REQUEST_OPEN.length) return undefined;
  const block = text.slice(end + DUME_REQUEST_CLOSE.length);
  const blockEnd = block.indexOf(DUME_INSTRUCTIONS_CLOSE);
  if (blockEnd === -1) return undefined;
  const guidanceEnd = block.lastIndexOf("\n\n[Dum-E ", blockEnd);
  if (guidanceEnd === -1 || block.slice(0, blockEnd) !== signed(block.slice(0, guidanceEnd))) {
    return undefined;
  }
  const rest = block.slice(blockEnd + DUME_INSTRUCTIONS_CLOSE.length).trimStart();
  return rest === "" || isDumeRuntimeBlock(rest) ? [DUME_REQUEST_OPEN.length, end] : undefined;
}

/** The display cut can split the envelope or a trailing runtime block. */
export function mayContainDumePromptInstructions(text: string): boolean {
  return DUME_PROMPT_START.test(text) || text.includes(DUME_RUNTIME_START);
}

/** Where the user's own text sits in an echoed or replayed prompt; all of `text` when Dum-E added nothing. */
export function dumeUserTextRange(text: string): readonly [start: number, end: number] {
  const requestFirst = requestFirstRange(text);
  if (requestFirst !== undefined) return requestFirst;
  const instructionsFirst = DUME_PROMPT_INSTRUCTIONS_ENVELOPE.exec(text)?.indices;
  const instructionsFirstRequest = instructionsFirst?.[1] ?? instructionsFirst?.[2];
  if (instructionsFirstRequest !== undefined) return instructionsFirstRequest;
  // ACP can append changed runtime instructions to a plain follow-up without a separator.
  const start = text.lastIndexOf(DUME_RUNTIME_START);
  if (start === -1 || !isDumeRuntimeBlock(text.slice(start))) return [0, text.length];
  return [0, text.slice(0, start).replace(/(?:^\s+|\r?\n)$/, "").length];
}

/** Unwraps Dum-E's prompt envelope and drops its runtime block when a provider echoes or replays a user prompt. */
export function stripDumePromptInstructions(text: string): string {
  return text.slice(...dumeUserTextRange(text));
}

const orchestrationInstructions = (hasBrowserTools: boolean) =>
  DUME_CODE_ORCHESTRATION_INSTRUCTIONS +
  (hasBrowserTools ? `\n${DUME_CODE_BROWSER_TOOL_INSTRUCTIONS.trim()}\n` : "");

function prependDumeOrchestrationInstructions(prompt: string, instructions: string): string {
  return `<dume_orchestration_instructions>${instructions.trim()}</dume_orchestration_instructions>\n\n<user_request>\n${prompt}\n</user_request>`;
}

/** For providers whose instructions ride on the prompt, so a compacted conversation loses them. */
export function dumeOrchestrationPrompt(input: {
  readonly prompt: string;
  readonly hasDumeMcp: boolean;
  readonly hasBrowserTools: boolean;
  readonly orchestrationDelivered: boolean;
  readonly browserInstructionsDelivered: boolean;
  /** Guidance for this provider's own tools, sent until `providerInstructionsDelivered`. */
  readonly providerInstructions?: string;
  readonly providerInstructionsDelivered?: boolean;
}): string {
  if (!input.hasDumeMcp) return input.prompt;
  const instructions = [
    ...(input.orchestrationDelivered
      ? [
          input.hasBrowserTools && !input.browserInstructionsDelivered
            ? DUME_CODE_BROWSER_TOOL_INSTRUCTIONS
            : undefined,
        ]
      : [orchestrationInstructions(input.hasBrowserTools)]),
    input.providerInstructionsDelivered === true ? undefined : input.providerInstructions,
  ].flatMap((part) => (part === undefined ? [] : [part.trim()]));
  return instructions.length === 0
    ? input.prompt
    : prependDumeOrchestrationInstructions(input.prompt, instructions.join("\n\n"));
}

export function dumeOrchestrationSystemPrompt(
  hasDumeMcp: boolean,
  hasBrowserTools: boolean,
): string | undefined {
  return hasDumeMcp ? orchestrationInstructions(hasBrowserTools) : undefined;
}
