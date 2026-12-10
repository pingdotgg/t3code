import type {
  NodeId,
  OrchestrationV2AppThread,
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
  OrchestrationV2TraceItem,
  OrchestrationV2TraceItemAction,
  OrchestrationV2TraceNode,
  OrchestrationV2TraceProviderTurn,
  OrchestrationV2TraceRun,
  OrchestrationV2TraceRuntimeRequest,
  OrchestrationV2TraceSubagent,
  OrchestrationV2TraceThread,
  OrchestrationV2TraceWorkflowAgent,
  OrchestrationV2TurnItem,
  ProviderDriverKind,
  ThreadId,
} from "@t3tools/contracts";
import { resolveT3McpToolId } from "./t3McpToolPresentation.ts";
import {
  classifyToolActivity,
  claudeSkillInvocation,
  collectToolFilePaths,
  dynamicToolTitle,
} from "./toolActivity.ts";
import { commandIndicatesFailure, compactDynamicToolOutput } from "./toolOutput.ts";

export const TRACE_DEFAULT_MAX_DEPTH = 3;
export const TRACE_MAX_DEPTH = 4;
export const TRACE_MAX_THREADS = 64;
export const TRACE_MAX_ITEMS_PER_THREAD = 1500;
export const TRACE_MAX_TOTAL_ITEMS = 4000;

// Structural markers, not agent activity; left in they would all count as "other" tool calls.
const TRACE_BOOKKEEPING_ITEM_TYPES: ReadonlySet<string> = new Set([
  "checkpoint",
  "fork",
  "handoff",
  "node",
  "notification",
  "provider_thread",
  "run",
  "run_interrupt_request",
  "run_interrupt_result",
  "system_notice",
  "thread_created",
]);

// The orchestrator records worktree setup as a command_execution with this literal input.
const WORKSPACE_PREPARATION_INPUT = "Preparing workspace";

export function isTraceBookkeepingItem(item: OrchestrationV2TurnItem): boolean {
  return (
    TRACE_BOOKKEEPING_ITEM_TYPES.has(item.type) ||
    (item.type === "command_execution" && item.input === WORKSPACE_PREPARATION_INPUT)
  );
}

const TRACE_MAX_NODES_PER_THREAD = 2000;
const TRACE_MAX_PROVIDER_TURNS_PER_THREAD = 500;

const MAX_TITLE_CHARS = 180;
const MAX_PATH_CHARS = 320;
const MAX_PATHS_PER_ITEM = 8;

const GENERIC_COMMAND_TITLES = new Set(["ran command", "run command", "command"]);

const WEB_TOOL_NAMES = new Set([
  "webfetch",
  "websearch",
  "fetchurl",
  "searchweb",
  "internetsearch",
  "readurlcontent",
  "weblookup",
]);

const READ_TOOL_NAMES = new Set([
  "read",
  "readfile",
  "viewfile",
  "viewfileoutline",
  "viewcodeitem",
  "openfile",
  "getfile",
  "readfilecontents",
  "cat",
]);

const EDIT_TOOL_NAMES = new Set([
  "edit",
  "editfile",
  "write",
  "writefile",
  "writetofile",
  "strreplace",
  "applypatch",
  "multiedit",
  "notebookedit",
  "replacefilecontent",
  "multireplacefilecontent",
  "createfile",
  "deletefile",
  "movefile",
  "patch",
]);

const SEARCH_TOOL_NAMES = new Set([
  "grep",
  "glob",
  "find",
  "rg",
  "ripgrep",
  "ls",
  "listdir",
  "listfiles",
  "listdirectory",
  "findbyname",
  "grepsearch",
  "filesearch",
  "codebasesearch",
  "semsearch",
  "semanticsearch",
  "readlints",
  "toolsearch",
]);

const COMMAND_TOOL_NAMES = new Set([
  "bash",
  "shell",
  "terminal",
  "runcommand",
  "execcommand",
  "executecommand",
  "runterminalcmd",
  "shellcommand",
  "powershell",
  "cmd",
]);

const SUBAGENT_TOOL_NAMES = new Set([
  "agent",
  "task",
  "subagent",
  "delegatetask",
  "spawnagent",
  "invokesubagent",
  "subagentspawn",
]);

const NON_TOOL_BOOKKEEPING_DYNAMIC_NAMES = new Set([
  "todowrite",
  "taskcreate",
  "taskupdate",
  "tasklist",
  "taskget",
  "subagenthandback",
]);

const EXTRA_PATH_KEYS = [
  "Path",
  "AbsolutePath",
  "TargetFile",
  "File",
  "DirectoryPath",
  "FilePath",
  "target_file",
  "targetFile",
  "absolute_path",
] as const;

function collectExtraCasePaths(value: unknown, out: string[], seen: Set<string>, depth = 0): void {
  if (depth > 4 || out.length >= MAX_PATHS_PER_ITEM) return;
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectExtraCasePaths(entry, out, seen, depth + 1);
      if (out.length >= MAX_PATHS_PER_ITEM) return;
    }
    return;
  }
  if (value === null || typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  for (const key of EXTRA_PATH_KEYS) {
    const candidate = record[key];
    if (typeof candidate !== "string") continue;
    const trimmed = candidate.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= MAX_PATHS_PER_ITEM) return;
  }
  for (const nestedKey of ["locations", "item", "input", "rawInput", "data", "changes"]) {
    if (nestedKey in record) {
      collectExtraCasePaths(record[nestedKey], out, seen, depth + 1);
      if (out.length >= MAX_PATHS_PER_ITEM) return;
    }
  }
}

const SHELL_WRAPPERS = new Set(["sh", "bash", "zsh", "dash", "ash", "ksh", "fish"]);
const WINDOWS_SHELLS = new Set([
  "cmd",
  "cmd.exe",
  "powershell",
  "powershell.exe",
  "pwsh",
  "pwsh.exe",
]);
const SKIPPABLE_PREFIX_PROGRAMS = new Set([
  "cd",
  "pushd",
  "popd",
  "export",
  "set",
  "setopt",
  "shopt",
  "unset",
  "source",
  ".",
  ":",
  "true",
  "local",
  "declare",
  "readonly",
  "umask",
  "ulimit",
]);
const TRANSPARENT_MODIFIERS = new Set([
  "env",
  "sudo",
  "time",
  "command",
  "builtin",
  "exec",
  "nohup",
  "nice",
  "ionice",
  "stdbuf",
  "caffeinate",
]);

function truncateSingleLine(
  value: string | null | undefined,
  maxChars = MAX_TITLE_CHARS,
): string | null {
  if (typeof value !== "string") return null;
  const collapsed = value.replace(/\s+/gu, " ").trim();
  if (collapsed.length === 0) return null;
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxChars - 1))}…`;
}

function stripLeadingComments(command: string): string {
  const lines = command.split(/\r?\n/u);
  const kept: string[] = [];
  let skipping = true;
  for (const line of lines) {
    const trimmed = line.trim();
    if (skipping && (trimmed.length === 0 || trimmed.startsWith("#"))) continue;
    skipping = false;
    kept.push(line);
  }
  return kept.join("\n").trim();
}

function splitTopLevelSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let escaping = false;
  let parenDepth = 0;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      current += ch;
      escaping = true;
      continue;
    }
    if (quote !== null) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      current += ch;
      continue;
    }
    if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
      current += ch;
      continue;
    }
    if (parenDepth === 0) {
      const next = command[i + 1];
      if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
        if (current.trim().length > 0) segments.push(current.trim());
        current = "";
        i += 1;
        continue;
      }
      if (ch === ";" || ch === "\n" || ch === "|") {
        if (current.trim().length > 0) segments.push(current.trim());
        current = "";
        continue;
      }
    }
    current += ch;
  }
  if (current.trim().length > 0) segments.push(current.trim());
  return segments;
}

function tokenizeSimple(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let escaping = false;

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

function normalizeProgramToken(token: string): string | null {
  const trimmed = token.trim();
  if (!trimmed || /^[<>()[\]{};|&$`#!%@:]/u.test(trimmed)) return null;
  const base = trimmed.split(/[\\/]/u).at(-1);
  if (!base) return null;
  const cleaned = base.replace(/\.exe$/iu, "");
  if (!cleaned || /\s/u.test(cleaned)) return null;
  return cleaned;
}

function extractProgramFromTokens(tokens: ReadonlyArray<string>, depth: number): string | null {
  if (depth > 4) return null;
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(token)) {
      i += 1;
      continue;
    }
    const program = normalizeProgramToken(token);
    if (program === null) return null;
    const lower = program.toLowerCase();

    if (TRANSPARENT_MODIFIERS.has(lower)) {
      i += 1;
      while (i < tokens.length) {
        const next = tokens[i]!;
        if (next === "--") {
          i += 1;
          break;
        }
        if (lower === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(next)) {
          i += 1;
          continue;
        }
        if (next.startsWith("-")) {
          if (
            (lower === "sudo" &&
              (next === "-u" || next === "-g" || next === "-C" || next === "-p")) ||
            (lower === "env" && (next === "-u" || next === "-C")) ||
            (lower === "nice" && next === "-n")
          ) {
            i += 2;
          } else {
            i += 1;
          }
          continue;
        }
        break;
      }
      continue;
    }

    if (lower === "timeout" || lower === "gtimeout") {
      i += 1;
      while (i < tokens.length && tokens[i]!.startsWith("-")) {
        if (tokens[i] === "-k" || tokens[i] === "-s") i += 2;
        else i += 1;
      }
      if (i < tokens.length && /^\d+(?:\.\d+)?[smhd]?$/u.test(tokens[i]!)) i += 1;
      continue;
    }

    if (lower === "bundle" && tokens[i + 1] === "exec" && tokens[i + 2] !== undefined) {
      i += 2;
      continue;
    }

    if (SHELL_WRAPPERS.has(lower)) {
      for (let j = i + 1; j < tokens.length; j += 1) {
        const flag = tokens[j]!;
        if (flag === "--") break;
        if (/^-[A-Za-z]*c[A-Za-z]*$/u.test(flag) || flag === "--command") {
          const inner = tokens[j + 1];
          if (inner) return extractTraceCommandProgramInternal(inner, depth + 1);
          return program;
        }
        if (!flag.startsWith("-")) break;
      }
      return program;
    }

    if (WINDOWS_SHELLS.has(lower)) {
      for (let j = i + 1; j < tokens.length; j += 1) {
        const flag = tokens[j]!.toLowerCase();
        if (flag === "/c" || flag === "/k" || flag === "-c" || flag === "-command") {
          const inner = tokens
            .slice(j + 1)
            .join(" ")
            .trim();
          if (inner) return extractTraceCommandProgramInternal(inner, depth + 1);
          return program;
        }
      }
      return program;
    }

    if (SKIPPABLE_PREFIX_PROGRAMS.has(lower)) {
      return null;
    }

    return program;
  }
  return null;
}

function extractTraceCommandProgramInternal(command: string, depth: number): string | null {
  if (depth > 4) return null;
  const cleaned = stripLeadingComments(command);
  if (cleaned.length === 0) return null;
  const segments = splitTopLevelSegments(cleaned);
  for (const segment of segments) {
    const tokens = tokenizeSimple(segment);
    if (tokens.length === 0) continue;
    const found = extractProgramFromTokens(tokens, depth);
    if (found !== null) return found;
  }
  return null;
}

/** Extracts the primary executable name from a shell command string for trace insights. */
export function extractTraceCommandProgram(command: string): string | null {
  return extractTraceCommandProgramInternal(command.slice(0, 4096), 0);
}

function normalizedToolToken(toolName: string | null | undefined): string | undefined {
  if (!toolName) return undefined;
  return toolName.replace(/[_\s-]/gu, "").toLowerCase();
}

export function classifyTraceItemAction(
  item: OrchestrationV2TurnItem,
): OrchestrationV2TraceItemAction {
  switch (item.type) {
    case "user_message":
      return "user";
    case "assistant_message":
    case "proposed_plan":
    case "todo_list":
      return "assistant";
    case "reasoning":
      return "reasoning";
    case "compaction":
      return "compaction";
    case "error":
      return "error";
    case "approval_request":
      return "approval";
    case "user_input_request":
    case "secret_request":
    case "link_request":
    case "feedback_request":
    case "handoff_request":
      return "user_input";
    case "subagent":
      return "subagent";
    case "file_change":
      return "edit";
    case "command_execution":
      return "command";
    case "file_search":
      return "search";
    case "web_search":
      return /\bgrep\b/iu.test(item.title ?? "") ? "search" : "web";
    case "dynamic_tool": {
      if (claudeSkillInvocation(item.toolName, item.input) !== undefined) {
        return "skill";
      }
      if (item.viewedImagePath !== undefined) {
        return "read";
      }
      const token = normalizedToolToken(item.toolName);
      if (token !== undefined) {
        if (NON_TOOL_BOOKKEEPING_DYNAMIC_NAMES.has(token)) {
          return "assistant";
        }
        if (WEB_TOOL_NAMES.has(token)) {
          return "web";
        }
        if (SUBAGENT_TOOL_NAMES.has(token)) {
          return "subagent";
        }
        if (READ_TOOL_NAMES.has(token)) {
          return "read";
        }
        if (EDIT_TOOL_NAMES.has(token)) {
          return "edit";
        }
        if (SEARCH_TOOL_NAMES.has(token)) {
          return "search";
        }
        if (COMMAND_TOOL_NAMES.has(token)) {
          return "command";
        }
      }
      const classified = classifyToolActivity({
        itemType: "dynamic_tool_call",
        title: item.title ?? undefined,
        data: {
          ...(item.toolName ? { toolName: item.toolName } : {}),
          input: item.input,
        },
      });
      if (classified === "read") return "read";
      if (classified === "file_change") return "edit";
      if (classified === "command") return "command";
      if (classified === "search") return "search";
      if (
        item.toolSource !== undefined ||
        resolveT3McpToolId(item.toolName) !== null ||
        (item.toolName !== null &&
          (item.toolName.includes("__") ||
            item.toolName.includes(".") ||
            item.toolName.includes("/") ||
            /^mcp[_:-]/iu.test(item.toolName)))
      ) {
        return "mcp";
      }
      return "other";
    }
    default:
      return "other";
  }
}

function collectBoundedPaths(rawPaths: ReadonlyArray<string>): string[] | undefined {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of rawPaths) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(
      trimmed.length <= MAX_PATH_CHARS ? trimmed : `${trimmed.slice(0, MAX_PATH_CHARS - 1)}…`,
    );
    if (result.length >= MAX_PATHS_PER_ITEM) break;
  }
  return result.length > 0 ? result : undefined;
}

function deriveTraceItemTitle(
  item: OrchestrationV2TurnItem,
  action: OrchestrationV2TraceItemAction,
  commandProgram: string | undefined,
  filePaths: ReadonlyArray<string> | undefined,
  skillName: string | undefined,
): string | null {
  switch (item.type) {
    case "command_execution": {
      const explicit = truncateSingleLine(item.title);
      if (explicit && !GENERIC_COMMAND_TITLES.has(explicit.toLowerCase())) {
        return explicit;
      }
      return truncateSingleLine(item.input, 120) ?? commandProgram ?? "Command";
    }
    case "file_change":
      return truncateSingleLine(item.title) ?? truncateSingleLine(item.fileName);
    case "file_search":
      return (
        truncateSingleLine(item.title) ??
        (item.pattern ? truncateSingleLine(`Search ${item.pattern}`) : "Search files")
      );
    case "web_search":
      return (
        truncateSingleLine(item.title) ??
        (item.patterns?.[0] ? truncateSingleLine(`Web: ${item.patterns[0]}`) : "Web search")
      );
    case "dynamic_tool": {
      if (skillName) return truncateSingleLine(`Skill: ${skillName}`);
      const described = dynamicToolTitle(item.toolName, item.input, item.title);
      if (described) return truncateSingleLine(described);
      const explicit = truncateSingleLine(item.title);
      if (explicit) return explicit;
      if (action === "read" && filePaths?.[0]) {
        return truncateSingleLine(`Read ${filePaths[0]}`);
      }
      return truncateSingleLine(item.toolName);
    }
    case "user_message": {
      const firstLine = item.text.split(/\r?\n/u).find((line) => line.trim().length > 0);
      return truncateSingleLine(firstLine, 100) ?? truncateSingleLine(item.title) ?? "User prompt";
    }
    case "assistant_message":
      return (
        truncateSingleLine(item.title) ??
        (item.phase === "commentary" ? "Commentary" : "Assistant response")
      );
    case "reasoning":
      return truncateSingleLine(item.title) ?? "Reasoning";
    case "proposed_plan":
      return truncateSingleLine(item.title) ?? "Proposed plan";
    case "compaction":
      return truncateSingleLine(item.title) ?? "Context compaction";
    case "error":
      return truncateSingleLine(item.title) ?? truncateSingleLine(item.failure.message, 160);
    case "subagent":
      return truncateSingleLine(item.title) ?? "Subagent";
    case "approval_request":
      return truncateSingleLine(item.title) ?? `Approval (${item.requestKind})`;
    case "user_input_request":
      return truncateSingleLine(item.title) ?? "User input requested";
    default:
      return truncateSingleLine(item.title) ?? item.type;
  }
}

/** Projects a full OrchestrationV2TurnItem into a metadata-only trace record with zero bodies. */
export function projectTurnItemToTraceItem(
  item: OrchestrationV2TurnItem,
): OrchestrationV2TraceItem {
  const action = classifyTraceItemAction(item);

  let commandProgram: string | undefined;
  let exitCode: number | undefined;
  let outputIndicatesFailure: boolean | undefined;
  let filePaths: string[] | undefined;
  let additions: number | undefined;
  let deletions: number | undefined;
  let toolName: string | undefined;
  let toolSourceName: string | undefined;
  let skillName: string | undefined;
  let subagentId: NodeId | undefined;
  let childThreadId: ThreadId | undefined;
  let requestId: OrchestrationV2TraceItem["requestId"] | undefined;
  let beforeTokenCount: number | undefined;
  let afterTokenCount: number | undefined;

  switch (item.type) {
    case "command_execution": {
      commandProgram = extractTraceCommandProgram(item.input) ?? undefined;
      exitCode = item.exitCode;
      if (commandIndicatesFailure(item)) {
        outputIndicatesFailure = true;
      }
      break;
    }
    case "file_change": {
      const rawPaths = [item.fileName, ...(item.changes?.map((change) => change.path) ?? [])];
      filePaths = collectBoundedPaths(rawPaths);
      additions = item.additions;
      deletions = item.deletions;
      break;
    }
    case "dynamic_tool": {
      toolName = item.toolName ?? undefined;
      toolSourceName = item.toolSource?.name;
      const skill = claudeSkillInvocation(item.toolName, item.input);
      skillName = skill?.name;
      if (action === "read" || action === "edit" || item.viewedImagePath !== undefined) {
        const extraPaths: string[] = [];
        collectExtraCasePaths(item.input, extraPaths, new Set<string>());
        const rawPaths = [
          ...(item.viewedImagePath ? [item.viewedImagePath] : []),
          ...collectToolFilePaths(item.input),
          ...extraPaths,
        ];
        filePaths = collectBoundedPaths(rawPaths);
      }
      if (compactDynamicToolOutput(item.output, item.toolName)?.isError === true) {
        outputIndicatesFailure = true;
      }
      break;
    }
    case "subagent": {
      subagentId = item.subagentId;
      childThreadId = item.childThreadId ?? undefined;
      break;
    }
    case "approval_request":
    case "user_input_request": {
      requestId = item.requestId;
      break;
    }
    case "compaction": {
      beforeTokenCount = item.beforeTokenCount;
      afterTokenCount = item.afterTokenCount;
      break;
    }
    default:
      break;
  }

  const title = deriveTraceItemTitle(item, action, commandProgram, filePaths, skillName);

  return {
    id: item.id,
    threadId: item.threadId,
    runId: item.runId,
    nodeId: item.nodeId,
    providerTurnId: item.providerTurnId,
    ordinal: item.ordinal,
    type: item.type,
    action,
    status: item.status,
    startedAt: item.startedAt,
    completedAt: item.completedAt,
    updatedAt: item.updatedAt,
    title,
    ...(filePaths !== undefined ? { filePaths } : {}),
    ...(additions !== undefined ? { additions } : {}),
    ...(deletions !== undefined ? { deletions } : {}),
    ...(commandProgram !== undefined ? { commandProgram } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(outputIndicatesFailure !== undefined ? { outputIndicatesFailure } : {}),
    ...(toolName !== undefined ? { toolName } : {}),
    ...(toolSourceName !== undefined ? { toolSourceName } : {}),
    ...(skillName !== undefined ? { skillName } : {}),
    ...(subagentId !== undefined ? { subagentId } : {}),
    ...(childThreadId !== undefined ? { childThreadId } : {}),
    ...(requestId !== undefined ? { requestId } : {}),
    ...(beforeTokenCount !== undefined ? { beforeTokenCount } : {}),
    ...(afterTokenCount !== undefined ? { afterTokenCount } : {}),
  };
}

function projectNodeToTraceNode(node: OrchestrationV2ExecutionNode): OrchestrationV2TraceNode {
  return {
    id: node.id,
    threadId: node.threadId,
    runId: node.runId,
    parentNodeId: node.parentNodeId,
    rootNodeId: node.rootNodeId,
    kind: node.kind,
    status: node.status,
    startedAt: node.startedAt,
    completedAt: node.completedAt,
  };
}

function projectSubagentToTraceSubagent(
  subagent: OrchestrationV2Subagent,
): OrchestrationV2TraceSubagent {
  const workflowAgents: OrchestrationV2TraceWorkflowAgent[] | undefined =
    subagent.workflow?.agents.map((agent) => ({
      index: agent.index,
      label: agent.label,
      ...(agent.agentId !== undefined ? { agentId: agent.agentId } : {}),
      ...(agent.childThreadId !== undefined ? { childThreadId: agent.childThreadId } : {}),
      state: agent.state,
      ...(agent.phaseIndex !== undefined ? { phaseIndex: agent.phaseIndex } : {}),
      ...(agent.phaseTitle !== undefined ? { phaseTitle: agent.phaseTitle } : {}),
      ...(agent.model !== undefined ? { model: agent.model } : {}),
      ...(agent.totalTokens !== undefined ? { totalTokens: agent.totalTokens } : {}),
      ...(agent.toolCalls !== undefined ? { toolCalls: agent.toolCalls } : {}),
      ...(agent.durationMs !== undefined ? { durationMs: agent.durationMs } : {}),
      ...(agent.queuedAt !== undefined ? { queuedAt: agent.queuedAt } : {}),
      ...(agent.startedAt !== undefined ? { startedAt: agent.startedAt } : {}),
      ...(agent.completedAt !== undefined ? { completedAt: agent.completedAt } : {}),
    }));

  const progress = truncateSingleLine(subagent.progress, 160);

  return {
    id: subagent.id,
    threadId: subagent.threadId,
    runId: subagent.runId,
    parentNodeId: subagent.parentNodeId,
    origin: subagent.origin,
    driver: subagent.driver,
    providerInstanceId: subagent.providerInstanceId,
    childThreadId: subagent.childThreadId,
    ...(subagent.remoteChild !== undefined
      ? {
          remoteChildLabel: subagent.remoteChild.label,
          remoteChildEnvironmentId: subagent.remoteChild.environmentId,
          remoteChildThreadId: subagent.remoteChild.threadId,
        }
      : {}),
    title: truncateSingleLine(subagent.title),
    model: subagent.model,
    ...(subagent.executedModel !== undefined ? { executedModel: subagent.executedModel } : {}),
    status: subagent.status,
    ...(progress !== null ? { progress } : {}),
    startedAt: subagent.startedAt,
    completedAt: subagent.completedAt,
    updatedAt: subagent.updatedAt,
    ...(subagent.workflow?.name !== undefined ? { workflowName: subagent.workflow.name } : {}),
    ...(subagent.workflow?.totalTokens !== undefined
      ? { workflowTotalTokens: subagent.workflow.totalTokens }
      : {}),
    ...(subagent.workflow?.toolCalls !== undefined
      ? { workflowToolCalls: subagent.workflow.toolCalls }
      : {}),
    ...(subagent.workflow?.durationMs !== undefined
      ? { workflowDurationMs: subagent.workflow.durationMs }
      : {}),
    ...(workflowAgents !== undefined && workflowAgents.length > 0 ? { workflowAgents } : {}),
  };
}

function projectProviderTurnToTraceProviderTurn(
  turn: OrchestrationV2ProviderTurn,
  threadId: ThreadId,
): OrchestrationV2TraceProviderTurn {
  return {
    id: turn.id,
    threadId,
    nodeId: turn.nodeId,
    runAttemptId: turn.runAttemptId,
    ordinal: turn.ordinal,
    status: turn.status,
    ...(turn.model !== undefined ? { model: turn.model } : {}),
    startedAt: turn.startedAt,
    completedAt: turn.completedAt,
    ...(turn.tokenUsage !== undefined ? { tokenUsage: turn.tokenUsage } : {}),
    ...(turn.turnTokenUsage !== undefined ? { turnTokenUsage: turn.turnTokenUsage } : {}),
  };
}

function projectRunToTraceRun(run: OrchestrationV2Run): OrchestrationV2TraceRun {
  return {
    id: run.id,
    threadId: run.threadId,
    ordinal: run.ordinal,
    status: run.status,
    startedAt: run.startedAt,
    completedAt: run.completedAt,
    createdAt: run.requestedAt,
  };
}

function projectRuntimeRequestToTraceRuntimeRequest(
  request: OrchestrationV2RuntimeRequest,
  threadId: ThreadId,
): OrchestrationV2TraceRuntimeRequest {
  return {
    id: request.id,
    threadId,
    nodeId: request.nodeId,
    providerTurnId: request.providerTurnId,
    kind: request.kind,
    status: request.status,
    createdAt: request.createdAt,
    resolvedAt: request.resolvedAt,
  };
}

export interface TraceThreadMetadataInput {
  readonly id: ThreadId;
  readonly title: string;
  readonly modelSelection: OrchestrationV2AppThread["modelSelection"];
  readonly providerInstanceId: OrchestrationV2AppThread["providerInstanceId"];
  readonly activeProviderThreadId: OrchestrationV2AppThread["activeProviderThreadId"];
  readonly createdAt: OrchestrationV2AppThread["createdAt"];
  readonly updatedAt: OrchestrationV2AppThread["updatedAt"];
}

const LOW_PRIORITY_TRUNCATION_ACTIONS: ReadonlySet<OrchestrationV2TraceItemAction> = new Set([
  "user",
  "assistant",
  "reasoning",
]);

function selectBoundedTraceItems(
  eligibleItems: ReadonlyArray<OrchestrationV2TurnItem>,
  maxItems: number,
): ReadonlyArray<OrchestrationV2TurnItem> {
  if (maxItems <= 0) return [];
  if (eligibleItems.length <= maxItems) return eligibleItems;
  // Prefer keeping tool, subagent, failure, approval, and compaction items over verbose text/reasoning chatter.
  const priorityIndices: number[] = [];
  const secondaryIndices: number[] = [];
  for (let i = 0; i < eligibleItems.length; i += 1) {
    const action = classifyTraceItemAction(eligibleItems[i]!);
    if (LOW_PRIORITY_TRUNCATION_ACTIONS.has(action)) {
      secondaryIndices.push(i);
    } else {
      priorityIndices.push(i);
    }
  }
  const keptIndices = new Set<number>();
  const keptPriority =
    priorityIndices.length > maxItems ? priorityIndices.slice(-maxItems) : priorityIndices;
  for (const idx of keptPriority) keptIndices.add(idx);
  const remaining = maxItems - keptIndices.size;
  if (remaining > 0 && secondaryIndices.length > 0) {
    for (const idx of secondaryIndices.slice(-remaining)) keptIndices.add(idx);
  }
  return eligibleItems.filter((_, idx) => keptIndices.has(idx));
}

/**
 * Distributes `totalBudget` across threads via max-min fair water-filling so no subagent
 * thread is starved to 0 items by an earlier large thread.
 */
export function allocateThreadItemBudgets(
  itemCounts: ReadonlyArray<number>,
  totalBudget = TRACE_MAX_TOTAL_ITEMS,
  perThreadCap = TRACE_MAX_ITEMS_PER_THREAD,
): ReadonlyArray<number> {
  const n = itemCounts.length;
  if (n === 0 || totalBudget <= 0) return itemCounts.map(() => 0);
  const demands = itemCounts.map((count) => Math.max(0, Math.min(perThreadCap, count)));
  const totalDemand = demands.reduce((sum, d) => sum + d, 0);
  if (totalDemand <= totalBudget) return demands;

  const allocations = new Array<number>(n).fill(0);
  let remainingBudget = totalBudget;
  let active = demands.map((_, index) => index).filter((index) => demands[index]! > 0);

  while (remainingBudget > 0 && active.length > 0) {
    const share = Math.floor(remainingBudget / active.length);
    if (share === 0) {
      for (const index of active) {
        if (remainingBudget <= 0) break;
        if (allocations[index]! < demands[index]!) {
          allocations[index]! += 1;
          remainingBudget -= 1;
        }
      }
      break;
    }
    const nextActive: number[] = [];
    let distributed = 0;
    for (const index of active) {
      const need = demands[index]! - allocations[index]!;
      const give = Math.min(need, share);
      allocations[index]! += give;
      distributed += give;
      if (allocations[index]! < demands[index]!) {
        nextActive.push(index);
      }
    }
    remainingBudget -= distributed;
    if (distributed === 0) break;
    active = nextActive;
  }
  return allocations;
}

export function projectThreadRecordsToTraceThread(input: {
  readonly thread: TraceThreadMetadataInput;
  readonly parentThreadId: ThreadId | null;
  readonly parentSubagentId: NodeId | null;
  readonly depth: number;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly nodes: ReadonlyArray<OrchestrationV2ExecutionNode>;
  readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
  readonly providerThreads?: ReadonlyArray<OrchestrationV2ProviderThread>;
  readonly providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
  readonly runtimeRequests: ReadonlyArray<OrchestrationV2RuntimeRequest>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly itemBudget: number;
}): OrchestrationV2TraceThread {
  const { thread } = input;
  const rolledBackRunIds = new Set(
    input.runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
  );
  // Exclude items from rolled-back runs so trace reflects surviving execution.
  const eligibleItems = input.turnItems
    .filter((item) => !isTraceBookkeepingItem(item))
    .filter((item) => item.runId === null || !rolledBackRunIds.has(item.runId))
    .sort((left, right) => left.ordinal - right.ordinal);
  const totalItemCount = eligibleItems.length;
  const maxItems = Math.max(0, Math.min(TRACE_MAX_ITEMS_PER_THREAD, input.itemBudget));
  const itemsTruncated = totalItemCount > maxItems;
  const selectedItems = selectBoundedTraceItems(eligibleItems, maxItems);

  const activeNodes = input.nodes.filter((node) => node.status !== "rolled_back");
  const boundedNodes =
    activeNodes.length > TRACE_MAX_NODES_PER_THREAD
      ? activeNodes.slice(-TRACE_MAX_NODES_PER_THREAD)
      : activeNodes;

  const boundedTurns =
    input.providerTurns.length > TRACE_MAX_PROVIDER_TURNS_PER_THREAD
      ? input.providerTurns.slice(-TRACE_MAX_PROVIDER_TURNS_PER_THREAD)
      : input.providerTurns;

  const activeProviderThread =
    input.providerThreads?.find((pt) => pt.id === thread.activeProviderThreadId) ??
    input.providerThreads?.[0];
  const driver: ProviderDriverKind | null =
    activeProviderThread?.driver ?? input.subagents[0]?.driver ?? null;

  return {
    threadId: thread.id,
    parentThreadId: input.parentThreadId,
    parentSubagentId: input.parentSubagentId,
    depth: input.depth,
    title: truncateSingleLine(thread.title) ?? thread.title,
    model: thread.modelSelection.model,
    driver,
    providerInstanceId: thread.providerInstanceId,
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
    runs: input.runs.filter((run) => run.status !== "rolled_back").map(projectRunToTraceRun),
    nodes: boundedNodes.map(projectNodeToTraceNode),
    subagents: input.subagents.map(projectSubagentToTraceSubagent),
    providerTurns: boundedTurns.map((turn) =>
      projectProviderTurnToTraceProviderTurn(turn, thread.id),
    ),
    runtimeRequests: input.runtimeRequests.map((req) =>
      projectRuntimeRequestToTraceRuntimeRequest(req, thread.id),
    ),
    items: selectedItems.map(projectTurnItemToTraceItem),
    itemsTruncated,
    totalItemCount,
  };
}
