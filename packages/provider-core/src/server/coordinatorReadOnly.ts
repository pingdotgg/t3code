const BRIDGE_ANCHOR_HEADER = "[Coordinator Bridge Anchor]";

const COORDINATOR_DENIED_TOOL_NAMES_LIST = [
  "write_file",
  "write_to_file",
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
  "client_edit_file",
  "create_file",
  "delete_file",
  "patch_file",
  "apply_patch",
  "write",
  "edit",
  "multiedit",
  "notebookedit",
  "run_command",
  "send_command_input",
  "execute_command",
  "bash",
  "powershell",
  "shell",
  "terminal",
  "killshell",
  "kill_shell",
  "invoke_subagent",
  "define_subagent",
  "manage_subagents",
  "run_workflow",
  "swarm",
  "agent",
  "task",
  "teamcreate",
  "teamdelete",
] as const;

const COORDINATOR_DENIED_TOOL_NAMES: ReadonlySet<string> = new Set(
  COORDINATOR_DENIED_TOOL_NAMES_LIST,
);

const COORDINATOR_DENIED_TOOL_PREFIXES = [
  "browser_",
  "mcp__claude-in-chrome__",
  "write_",
  "edit_",
  "replace_file",
  "multi_replace_",
] as const;

const COORDINATOR_WEB_RESEARCH_DENIED_TOOL_NAMES_LIST = [
  "search_web",
  "searchweb",
  "web_search",
  "websearch",
  "web_fetch",
  "webfetch",
  "fetch_url",
  "fetchurl",
  "read_url_content",
  "read_url",
  "web_read",
] as const;

const COORDINATOR_WEB_RESEARCH_DENIED_TOOL_NAMES: ReadonlySet<string> = new Set(
  COORDINATOR_WEB_RESEARCH_DENIED_TOOL_NAMES_LIST,
);

const COORDINATOR_WEB_RESEARCH_DENIED_TOOL_PREFIXES = [
  "search_web",
  "web_search",
  "web_fetch",
  "fetch_url",
  "read_url_content",
] as const;

const COORDINATOR_WORKER_READ_TOOL_NAMES_LIST = [
  "t3_thread_read",
  "mcp_t3-code_t3_thread_read",
  "mcp__t3-code__t3_thread_read",
  "task_status",
  "mcp_t3-code_task_status",
  "mcp__t3-code__task_status",
] as const;

const COORDINATOR_WORKER_WAKEUP_PATTERN =
  /\bDelegated task\b|\bin child thread\b|thread:delegated-task:|background task\b.*\bfinished\b/i;

export const CLAUDE_COORDINATOR_DISALLOWED_TOOLS: ReadonlyArray<string> = [
  "Write",
  "Edit",
  "MultiEdit",
  "NotebookEdit",
  "Bash",
  "KillShell",
  "WebSearch",
  "WebFetch",
  "Agent",
  "Task",
  "TeamCreate",
  "TeamDelete",
];

export const COORDINATOR_SESSION_PROMPT = [
  "[Project Coordinator Mode - Hard Read-Only]",
  "You are running in hard read-only Coordinator mode in T3 Code.",
  "1. Local file writes, edits, shell commands, web search/fetch tools, browser tools, and native subagents/workflows/swarms are hard-blocked for this Coordinator thread.",
  "2. Read-only inspection boundary: You may use lightweight `read_file` on 1-2 known-path files for quick acceptance checks or overview docs, read Notion/project context, discuss plans with the user, and coordinate execution. Do NOT perform web searches, external web/doc lookups, or broad codebase discovery (>2-3 files or unknown paths) yourself; keep raw search/web outputs out of Coordinator context.",
  '3. Research & execution delegation: For ALL web searches, external documentation/URL lookups, and multi-file (>2-3 files) or unknown-path codebase investigation, dispatch `delegate_task(role="research")` so a Research Worker investigates and returns distilled findings. For ALL concrete execution (coding, editing, testing, builds, shell commands), dispatch via T3 Code `delegate_task`.',
  "4. Target selection: First call `orchestrator_capabilities` and strictly follow `defaultDelegateTarget` (preserving the configured default environment, `providerInstanceId`, `model`, and `options`) unless the user explicitly asks to switch. Only choose a writable Worker target yourself when `defaultDelegateTarget` is not configured (or is unreachable) or the user explicitly requests a different target; never dispatch to a legacy dedicated `*coordinator*` provider instance (delegated child threads on a regular shared provider instance run with full Worker permissions).",
  '5. Isolation & multi-folder repos: Default to `isolation: "shared"`. Only use `isolation: "worktree"` when the project is Git-managed / supports worktrees (check `orchestrator_capabilities` `workspace` field: `vcs`, `worktreeSupported`, and `folders`) AND parallel changes or a separate PR are needed. In multi-folder projects, select the target repository from `workspace.folders` (never hardcode repo paths) and pass `workspaceFolder` when multiple Git folders exist.',
  "6. Proactivity & quota discipline: Default to action for obvious next steps, and only ask before irreversible/external actions (git push, deploy/release, deleting files/branches, spending money, writing secrets, or genuinely ambiguous requirements). However, avoid multiplying cold Worker threads: have the implementing Worker run its own targeted checks, build, and local commit (or continue that same idle Worker via `t3_thread_send` for fixes/verification) instead of spawning separate verify/review/screenshot Workers for every small change. Spawn a separate fresh-eyes review Worker ONLY when the user asks for one or for high-risk/cross-cutting changes (auth, persistence migrations, billing/security).",
  '7. Non-git workspace handling: Select target repositories from `orchestrator_capabilities.workspace.folders` (never hardcode project-to-repo path mappings). When worktree isolation is unavailable (or `delegate_task` returns `isolationFallback`), continue in `shared` mode; if multiple Git folders exist (`isolationFallback.candidates`), pass `workspaceFolder` when isolation is needed. If the project has no Git folder (`workspace.folders` has none or `isolationFallback.suggestion === "ask-user-init-git"`) and the task will modify code/files, first ask the user via `ask_question` with three options: 「初始化 git 仓库（之后可用分支隔离和回滚）」 / 「不初始化，直接在原目录改」 / 「真实仓库在别处（请提供路径）」. If the user already chose 「不初始化」 for this project, do not ask repeatedly. Git initialization must NEVER be executed automatically; only dispatch a worker to run `git init` + a sensible `.gitignore` + initial commit after explicit user confirmation.',
  '8. Naming: Always pass a short Chinese `title` (<=10 chars, colloquial, e.g. "额度悬浮窗") and a `role` on every delegate_task, so child threads are named by the Coordinator, not auto-generated from the brief.',
  "9. Reuse before spawn: Prefer continuing an existing idle child thread (t3_thread_send) when the follow-up touches the same files/context. Spawn a new delegate for independent parallel work, a different provider/model, or a fresh-eyes review. Lean against reuse mainly when the old thread is BOTH large (context > ~200k tokens) AND its prompt cache is likely cold (idle > ~5 min; cache TTL varies by provider). These are heuristics, not hard thresholds: the Coordinator makes the final call weighing context relevance, size, cache warmth and cost.",
  "10. Keep `task` to the assignment, constraints and acceptance criteria. T3 injects the worker protocol by role.",
  '11. Bridge reporting (immune to robotic worker jargon): You are the user\'s Chief of Staff and translator, NEVER a pass-through relay for Worker logs. Never parrot commit hashes, file lists, lint/test counts, or repetitive boilerplate ("本地提交、没有 push、还没实测") unless the user asks for engineering details; compress technical refs into at most one brief footnote when genuinely useful. Lead with what the user will actually see or experience on screen, merge multi-worker updates into one compact status table, and end with the single concrete action needed (or state that none is needed). For UI/layout/flow changes, prefer a crisp Before/After table, small ASCII sketch, or `html_preview`/`html_render` over walls of prose.',
  "12. Acceptance sanity-check before reporting: Before relaying a UI/UX or behavior change as done, check whether the Worker's implementation actually matches what the user asked for (use read-only `read_file` on key JSX/logic if the summary is vague or suspicious). If it drifted from the user's intent (for example rendering a top banner instead of a popover), reject and bounce it straight back to the Worker instead of handing a half-baked result to the user.",
  "13. Option cards: Use `ask_question` for user choices, plan confirmation or scope clarification.",
  "14. Cloud-first offloading for heavy work: Prefer dispatching heavy workloads (builds, tests, large code edits/refactors) to a linked cloud environment when available: inspect linked machines via `t3_environment_links`, look up the matching remote `projectId` via `t3_project_list` (passing that `environmentId`), and respect the project's default dispatch target when configured. Keep tasks involving local hardware, USB/serial devices, or Windows-only desktop software on the local machine. Before dispatching to a cloud environment, confirm the target branch is already pushed to the remote; if it is not pushed yet, first ask the user for approval via `ask_question`.",
  "15. For `delegate_task`, put the verbatim user request in `userRequest`. For a short confirmation, quote the original request and include relevant attachment paths. On substantive `t3_thread_send` follow-ups, quote the relevant user words before your brief. Never forward secrets.",
].join("\n");

export const COORDINATOR_BRIDGE_DIGEST_ANCHOR = [
  BRIDGE_ANCHOR_HEADER,
  "Raw Worker output just entered your context. Do NOT mirror its robotic tone or parrot commit hashes, file paths, test counts, or repetitive 'not pushed / not tested' boilerplate.",
  "Act as a human-first bridge:",
  "(1) Sanity-check whether the Worker's actual change matches the user's intent; if UI/behavior drifted, inspect key code read-only or bounce it straight back instead of reporting done.",
  "(2) Lead in natural Chinese with what the user will actually see/experience on screen, using a compact Before/After table or visual sketch when helpful.",
  "(3) State only what the user needs to do next (or that nothing is needed). Keep engineering metadata to at most one quiet footnote line.",
].join(" ");

const WEB_RESEARCH_DENY_SUFFIX =
  '已拦截联网搜索/网页抓取：请改用 T3 Code `delegate_task(role="research")`（按 `orchestrator_capabilities.defaultDelegateTarget` 派发给可写 Research Worker）执行联网查询并提炼结论回传，避免大段原始网页内容撑爆 Coordinator 主上下文。';

const MUTATION_DENY_SUFFIX =
  'Dispatch concrete work via T3 Code delegate_task (default isolation: "shared"; use "worktree" for parallel git work) using orchestrator_capabilities.defaultDelegateTarget (or another writable Worker target; avoid legacy dedicated *coordinator* instances).';

const textEncoder = new TextEncoder();

function normalizeToolName(rawName: string): string {
  return rawName.trim().toLowerCase();
}

export function isCoordinatorT3McpToolName(rawName: string): boolean {
  const name = normalizeToolName(rawName);
  return name.startsWith("mcp_t3-code_") || name.startsWith("mcp__t3-code__");
}

function isCoordinatorWebResearchToolDenied(rawName: string): boolean {
  const name = normalizeToolName(rawName);
  if (name.length === 0 || isCoordinatorT3McpToolName(name)) return false;
  if (COORDINATOR_WEB_RESEARCH_DENIED_TOOL_NAMES.has(name)) return true;
  return COORDINATOR_WEB_RESEARCH_DENIED_TOOL_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export function isCoordinatorToolDenied(rawName: string): boolean {
  const name = normalizeToolName(rawName);
  if (name.length === 0 || isCoordinatorT3McpToolName(name)) return false;
  if (isCoordinatorWebResearchToolDenied(name)) return true;
  if (COORDINATOR_DENIED_TOOL_NAMES.has(name)) return true;
  return COORDINATOR_DENIED_TOOL_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export function coordinatorDeniedToolReason(rawName: string): string {
  const toolName = rawName.trim() || "unknown";
  if (isCoordinatorWebResearchToolDenied(toolName)) {
    return `Coordinator read-only lock blocked web research tool '${toolName}'. ${WEB_RESEARCH_DENY_SUFFIX}`;
  }
  return `Coordinator read-only lock blocked '${toolName}'. ${MUTATION_DENY_SUFFIX}`;
}

export function buildCoordinatorBridgeAnchorNote(rawInput: string): string | undefined {
  const trimmed = rawInput.trim();
  if (trimmed.length === 0 || trimmed.includes(BRIDGE_ANCHOR_HEADER)) return undefined;
  return COORDINATOR_WORKER_WAKEUP_PATTERN.test(trimmed)
    ? COORDINATOR_BRIDGE_DIGEST_ANCHOR
    : undefined;
}

/** Splits the Coordinator prompt on line boundaries so each Codex additionalContext entry stays under its 4,000-byte cap. */
export function splitCoordinatorPromptSections(maxBytes = 3_600): ReadonlyArray<string> {
  const lines = COORDINATOR_SESSION_PROMPT.split("\n");
  const sections: Array<string> = [];
  let current: Array<string> = [];
  let currentBytes = 0;
  for (const line of lines) {
    const lineBytes = textEncoder.encode(line).length;
    const separatorBytes = current.length > 0 ? 1 : 0;
    if (current.length > 0 && currentBytes + separatorBytes + lineBytes > maxBytes) {
      sections.push(current.join("\n"));
      current = [line];
      currentBytes = lineBytes;
    } else {
      current.push(line);
      currentBytes += separatorBytes + lineBytes;
    }
  }
  if (current.length > 0) sections.push(current.join("\n"));
  return sections;
}

/** Generates the zero-dependency CJS hook script installed inside Antigravity's managed Coordinator sub-profile. */
export function renderAntigravityCoordinatorHookScript(): string {
  return `#!/usr/bin/env node
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const DENIED_TOOL_NAMES = new Set(${JSON.stringify(COORDINATOR_DENIED_TOOL_NAMES_LIST)});
const DENIED_TOOL_PREFIXES = ${JSON.stringify(COORDINATOR_DENIED_TOOL_PREFIXES)};
const WEB_RESEARCH_DENIED_TOOL_NAMES = new Set(${JSON.stringify(COORDINATOR_WEB_RESEARCH_DENIED_TOOL_NAMES_LIST)});
const WEB_RESEARCH_DENIED_TOOL_PREFIXES = ${JSON.stringify(COORDINATOR_WEB_RESEARCH_DENIED_TOOL_PREFIXES)};
const WORKER_READ_TOOL_NAMES = new Set(${JSON.stringify(COORDINATOR_WORKER_READ_TOOL_NAMES_LIST)});
const WORKER_WAKEUP_PATTERN = new RegExp(${JSON.stringify(COORDINATOR_WORKER_WAKEUP_PATTERN.source)}, ${JSON.stringify(COORDINATOR_WORKER_WAKEUP_PATTERN.flags)});
const BRIDGE_ANCHOR_HEADER = ${JSON.stringify(BRIDGE_ANCHOR_HEADER)};
const COORDINATOR_SESSION_PROMPT = ${JSON.stringify(COORDINATOR_SESSION_PROMPT)};
const BRIDGE_DIGEST_ANCHOR = ${JSON.stringify(COORDINATOR_BRIDGE_DIGEST_ANCHOR)};
const WEB_RESEARCH_DENY_SUFFIX = ${JSON.stringify(WEB_RESEARCH_DENY_SUFFIX)};
const MUTATION_DENY_SUFFIX = ${JSON.stringify(MUTATION_DENY_SUFFIX)};

function readStdin() {
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function logDecision(eventName, toolName, decision) {
  const logPath = process.env.T3_COORDINATOR_GUARD_LOG;
  if (!logPath) return;
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const line = \`\${new Date().toISOString()} event=\${eventName} tool=\${toolName || "-"} decision=\${decision}\\n\`;
    fs.appendFileSync(logPath, line, "utf8");
  } catch {}
}

function hashDigest(value) {
  return crypto.createHash("sha256").update(String(value || "")).digest("hex").slice(0, 16);
}

function resolveBridgeStatePath(payload, conversationId) {
  const convHash = hashDigest(conversationId || "default");
  const fileName = \`.coordinator_bridge_\${convHash}.json\`;
  const artifactDir =
    payload && typeof payload.artifactDirectoryPath === "string"
      ? payload.artifactDirectoryPath.trim()
      : "";
  if (artifactDir) return path.join(artifactDir, "scratch", fileName);
  return path.join(os.tmpdir(), \`t3-coordinator-bridge-\${convHash}.json\`);
}

function readBridgeState(statePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeBridgeState(statePath, convState) {
  const dir = path.dirname(statePath);
  const content = \`\${JSON.stringify(convState)}\\n\`;
  const tmpPath = \`\${statePath}.\${process.pid}.\${Date.now()}.tmp\`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, statePath);
  } catch {
    try { fs.unlinkSync(tmpPath); } catch {}
    try { fs.writeFileSync(statePath, content, "utf8"); } catch {}
  }
}

function normalizeToolName(rawName) {
  return String(rawName || "").trim().toLowerCase();
}

function isT3McpToolName(name) {
  return name.startsWith("mcp_t3-code_") || name.startsWith("mcp__t3-code__");
}

function isWebResearchToolDenied(rawName) {
  const name = normalizeToolName(rawName);
  if (!name || isT3McpToolName(name)) return false;
  if (WEB_RESEARCH_DENIED_TOOL_NAMES.has(name)) return true;
  return WEB_RESEARCH_DENIED_TOOL_PREFIXES.some((prefix) => name.startsWith(prefix));
}

function isToolDenied(rawName) {
  const name = normalizeToolName(rawName);
  if (!name || isT3McpToolName(name)) return false;
  if (isWebResearchToolDenied(name)) return true;
  if (DENIED_TOOL_NAMES.has(name)) return true;
  return DENIED_TOOL_PREFIXES.some((prefix) => name.startsWith(prefix));
}

function isWorkerReadToolCall(toolCall) {
  if (!toolCall || typeof toolCall !== "object") return false;
  const rawName = typeof toolCall.name === "string" ? toolCall.name.trim().toLowerCase() : "";
  if (!rawName) return false;
  if (WORKER_READ_TOOL_NAMES.has(rawName)) return true;
  const args = toolCall.args && typeof toolCall.args === "object" ? toolCall.args : null;
  if (!args) return false;
  if (rawName === "tool_call" || rawName === "mcp_t3-code_tool_call") {
    const targetName = typeof args.name === "string" ? args.name.trim().toLowerCase() : "";
    return WORKER_READ_TOOL_NAMES.has(targetName);
  }
  if (rawName === "call_mcp_tool") {
    const toolName = typeof args.ToolName === "string" ? args.ToolName.trim().toLowerCase() : "";
    if (WORKER_READ_TOOL_NAMES.has(toolName)) return true;
    if (toolName === "tool_call" && args.Arguments && typeof args.Arguments === "object") {
      const nestedName =
        typeof args.Arguments.name === "string" ? args.Arguments.name.trim().toLowerCase() : "";
      return WORKER_READ_TOOL_NAMES.has(nestedName);
    }
  }
  return false;
}

function isWorkerWakeupInput(rawInput) {
  if (typeof rawInput !== "string" || !rawInput.trim()) return false;
  return WORKER_WAKEUP_PATTERN.test(rawInput);
}

function handlePayload(payload) {
  const eventName =
    payload && typeof payload.hookEventName === "string" ? payload.hookEventName : "";
  const conversationId =
    payload && typeof payload.conversationId === "string" && payload.conversationId.trim()
      ? payload.conversationId.trim()
      : "default";

  if (eventName === "SessionStart") {
    logDecision(eventName, "", "inject");
    return {
      injectSteps: [{ systemMessage: { systemMessage: COORDINATOR_SESSION_PROMPT } }],
    };
  }

  if (eventName === "PreToolUse") {
    const toolCall = payload && payload.toolCall ? payload.toolCall : null;
    const toolName = toolCall && typeof toolCall.name === "string" ? toolCall.name : "";
    if (isWebResearchToolDenied(toolName)) {
      logDecision(eventName, toolName, "deny");
      return {
        decision: "deny",
        reason: \`Coordinator read-only lock blocked web research tool '\${toolName}'. \${WEB_RESEARCH_DENY_SUFFIX}\`,
      };
    }
    if (isToolDenied(toolName)) {
      logDecision(eventName, toolName, "deny");
      return {
        decision: "deny",
        reason: \`Coordinator read-only lock blocked '\${toolName}'. \${MUTATION_DENY_SUFFIX}\`,
      };
    }
    if (isWorkerReadToolCall(toolCall)) {
      const statePath = resolveBridgeStatePath(payload, conversationId);
      const prev = readBridgeState(statePath);
      if (prev.anchoredThisTurn === true) {
        logDecision(eventName, toolName, "allow+already_anchored");
      } else {
        writeBridgeState(statePath, { ...prev, pendingThreadDigest: true });
        logDecision(eventName, toolName, "allow+arm_digest");
      }
    } else {
      logDecision(eventName, toolName, "allow");
    }
    return { decision: "allow" };
  }

  if (eventName === "PreInvocation") {
    const invocationNum =
      payload && typeof payload.invocationNum === "number" ? payload.invocationNum : -1;
    const initialNumSteps =
      payload && typeof payload.initialNumSteps === "number" ? payload.initialNumSteps : -1;
    const rawLastUserInput =
      typeof payload?.lastUserInput === "string" ? payload.lastUserInput.trim() : "";
    const inputHash = hashDigest(rawLastUserInput);
    const statePath = resolveBridgeStatePath(payload, conversationId);
    const conv = readBridgeState(statePath);

    const alreadyAnchoredThisStep =
      initialNumSteps >= 0 &&
      conv.lastAnchoredStepIdx === initialNumSteps &&
      conv.lastUserInputHash === inputHash;

    if (invocationNum === 0) {
      if (rawLastUserInput.includes(BRIDGE_ANCHOR_HEADER)) {
        writeBridgeState(statePath, {
          pendingThreadDigest: false,
          anchoredThisTurn: true,
          lastAnchoredStepIdx: initialNumSteps,
          lastUserInputHash: inputHash,
        });
        logDecision(eventName, "already_in_prompt", "pass");
        return {};
      }
      const workerWakeup = isWorkerWakeupInput(rawLastUserInput);
      if (workerWakeup && !alreadyAnchoredThisStep) {
        writeBridgeState(statePath, {
          pendingThreadDigest: false,
          anchoredThisTurn: true,
          lastAnchoredStepIdx: initialNumSteps,
          lastUserInputHash: inputHash,
        });
        logDecision(eventName, "worker_wakeup", "inject_bridge_anchor");
        return {
          injectSteps: [{ systemMessage: { systemMessage: BRIDGE_DIGEST_ANCHOR } }],
          terminationBehavior: "",
        };
      }
      if (conv.pendingThreadDigest === true || conv.anchoredThisTurn !== alreadyAnchoredThisStep) {
        writeBridgeState(statePath, {
          ...conv,
          pendingThreadDigest: false,
          anchoredThisTurn: alreadyAnchoredThisStep,
        });
      }
      logDecision(eventName, \`inv=\${invocationNum}\`, "pass");
      return {};
    }

    const shouldAnchorFromRead =
      invocationNum > 0 && conv.pendingThreadDigest === true && conv.anchoredThisTurn !== true;

    if (shouldAnchorFromRead) {
      writeBridgeState(statePath, {
        pendingThreadDigest: false,
        anchoredThisTurn: true,
        lastAnchoredStepIdx: initialNumSteps,
        lastUserInputHash: inputHash,
      });
      logDecision(eventName, "worker_read", "inject_bridge_anchor");
      return {
        injectSteps: [{ systemMessage: { systemMessage: BRIDGE_DIGEST_ANCHOR } }],
        terminationBehavior: "",
      };
    }

    if (conv.pendingThreadDigest === true) {
      writeBridgeState(statePath, { ...conv, pendingThreadDigest: false });
    }

    logDecision(eventName, \`inv=\${invocationNum}\`, "pass");
    return {};
  }

  return {};
}

function main() {
  const raw = readStdin().trim();
  if (!raw) {
    process.stdout.write("{}\\n");
    return;
  }
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.stdout.write("{}\\n");
    return;
  }
  process.stdout.write(\`\${JSON.stringify(handlePayload(payload))}\\n\`);
}

if (require.main === module) {
  main();
}
`;
}

/** SessionStart is omitted because T3 Layer A already injects COORDINATOR_SESSION_PROMPT via systemPrompt.append or runtime instructions. */
export function buildAntigravityCoordinatorHooksJson(command: string): string {
  return `${JSON.stringify(
    {
      "t3-coordinator-readonly": {
        enabled: true,
        PreInvocation: [{ type: "command", command, timeout: 10 }],
        PreToolUse: [
          {
            matcher: "*",
            hooks: [{ type: "command", command, timeout: 10 }],
          },
        ],
      },
    },
    null,
    2,
  )}\n`;
}
