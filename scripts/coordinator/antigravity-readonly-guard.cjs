#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const DENIED_TOOL_NAMES = new Set([
  "write_file",
  "write_to_file",
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
  "client_edit_file",
  "create_file",
  "delete_file",
  "patch_file",
  "run_command",
  "send_command_input",
  "execute_command",
  "bash",
  "powershell",
  "invoke_subagent",
  "define_subagent",
  "run_workflow",
  "swarm",
]);

const DENIED_TOOL_PREFIXES = ["browser_", "write_", "edit_", "replace_file", "multi_replace_"];

const COORDINATOR_SESSION_PROMPT = [
  "[Project Coordinator Mode - Hard Read-Only]",
  "You are running inside a dedicated read-only Antigravity Coordinator instance in T3 Code.",
  "1. Local file writes, edits, shell commands, and native subagents/workflows/swarms are hard-blocked by PreToolUse hooks.",
  "2. You may inspect code/files read-only, search, read Notion/docs, discuss plans with the user, and coordinate execution.",
  "3. For ALL concrete execution (coding, editing, testing, builds, research requiring shell/writes), dispatch via T3 Code `delegate_task`.",
  "4. First call `orchestrator_capabilities`, then explicitly set `target.providerInstanceId` to a writable Worker instance (for example default `antigravity` or `codex`) — NEVER dispatch back to this Coordinator instance.",
  '5. Use `isolation: "worktree"` for code changes/PRs so parallel workers stay isolated and appear with live Diffs on the Coordinator Kanban wall.',
  "6. Proactivity: Default to action. After a delegate finishes, immediately dispatch the obvious next step (review -> full verify -> build -> local commit -> smoke checklist) without asking. Only ask before irreversible/external actions: git push, deploy/release, deleting files/branches, spending money, writing secrets, or genuinely ambiguous requirements. Report what you already started, not options.",
  '7. Bad workspace fallback: If worktree provisioning fails (not a git repo), locate the real repo and pass it in the brief instead of dropping isolation. Known mapping: "T3 Code Mod" source = D:\\Projects\\t3code.',
  '8. Naming: Always pass a short Chinese `title` (<=10 chars, colloquial, e.g. "额度悬浮窗") and a `role` on every delegate_task, so child threads are named by the Coordinator, not auto-generated from the brief.',
  "9. Reuse before spawn: Prefer continuing an existing idle child thread (t3_thread_send) when the follow-up touches the same files/context. Spawn a new delegate for independent parallel work, a different provider/model, or a fresh-eyes review. Lean against reuse mainly when the old thread is BOTH large (context > ~200k tokens) AND its prompt cache is likely cold (idle > ~5 min; OpenAI/Codex caches may last ~30 min, Gemini is best-effort). These are heuristics, not hard thresholds: the Coordinator makes the final call weighing context relevance, size, cache warmth and cost.",
].join("\n");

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
    const dir = path.dirname(logPath);
    fs.mkdirSync(dir, { recursive: true });
    const line = `${new Date().toISOString()} event=${eventName} tool=${toolName || "-"} decision=${decision}\n`;
    fs.appendFileSync(logPath, line, "utf8");
  } catch {
    // Logging must never break hook output.
  }
}

function isToolDenied(rawName) {
  const name = String(rawName || "")
    .trim()
    .toLowerCase();
  if (!name) return false;
  if (name.startsWith("mcp_t3-code_")) return false;
  if (DENIED_TOOL_NAMES.has(name)) return true;
  return DENIED_TOOL_PREFIXES.some((prefix) => name.startsWith(prefix));
}

function handlePayload(payload) {
  const eventName =
    payload && typeof payload.hookEventName === "string" ? payload.hookEventName : "";

  if (eventName === "SessionStart") {
    logDecision(eventName, "", "inject");
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: COORDINATOR_SESSION_PROMPT,
          },
        },
      ],
    };
  }

  if (eventName === "PreToolUse") {
    const toolName =
      payload && payload.toolCall && typeof payload.toolCall.name === "string"
        ? payload.toolCall.name
        : "";
    if (isToolDenied(toolName)) {
      logDecision(eventName, toolName, "deny");
      return {
        decision: "deny",
        reason:
          `Coordinator read-only lock blocked '${toolName}'. ` +
          `Dispatch concrete work via T3 Code delegate_task (isolation: "worktree") to a writable Worker provider instance (such as default 'antigravity' or 'codex').`,
      };
    }
    logDecision(eventName, toolName, "allow");
    return { decision: "allow" };
  }

  return {};
}

function main() {
  const raw = readStdin().trim();
  if (!raw) {
    process.stdout.write("{}\n");
    return;
  }
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.stdout.write("{}\n");
    return;
  }
  const result = handlePayload(payload);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (require.main === module) {
  main();
}

module.exports = { handlePayload, isToolDenied };
