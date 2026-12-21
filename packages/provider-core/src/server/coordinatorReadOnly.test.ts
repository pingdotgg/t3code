// oxlint-disable effecttsgo/node-builtin-import -- Spawns the generated standalone Node CJS hook script over stdin/stdout in a temp directory.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import {
  buildAntigravityCoordinatorHooksJson,
  buildCoordinatorBridgeAnchorNote,
  COORDINATOR_BRIDGE_DIGEST_ANCHOR,
  COORDINATOR_SESSION_PROMPT,
  coordinatorDeniedToolReason,
  isCoordinatorT3McpToolName,
  isCoordinatorToolDenied,
  renderAntigravityCoordinatorHookScript,
  splitCoordinatorPromptSections,
} from "./coordinatorReadOnly.ts";

const VENDOR_OR_PROVIDER_PREFERENCE_PATTERN =
  /\b(antigravity|codex|openai|gemini|claude)\b|separate-quota|quota pool|best-effort/i;

interface GuardResult {
  readonly decision?: "allow" | "deny";
  readonly reason?: string;
  readonly injectSteps?: ReadonlyArray<{
    readonly systemMessage?: { readonly systemMessage?: string };
  }>;
}

describe("coordinatorReadOnly", () => {
  it("keeps the Coordinator protocol provider-agnostic and supports single-instance shared providers", () => {
    expect(COORDINATOR_SESSION_PROMPT).toContain("[Project Coordinator Mode - Hard Read-Only]");
    expect(COORDINATOR_SESSION_PROMPT).toContain('delegate_task(role="research")');
    expect(COORDINATOR_SESSION_PROMPT).toContain("orchestrator_capabilities");
    expect(COORDINATOR_SESSION_PROMPT).toContain("defaultDelegateTarget");
    expect(COORDINATOR_SESSION_PROMPT).toContain("delegated child threads on a regular shared");
    expect(COORDINATOR_SESSION_PROMPT).not.toMatch(VENDOR_OR_PROVIDER_PREFERENCE_PATTERN);
    expect(COORDINATOR_BRIDGE_DIGEST_ANCHOR).not.toMatch(VENDOR_OR_PROVIDER_PREFERENCE_PATTERN);
  });

  it("splits the Coordinator prompt into Codex-safe UTF-8 chunks without losing content", () => {
    const sections = splitCoordinatorPromptSections(3_600);
    expect(sections.length).toBeGreaterThan(1);
    for (const section of sections) {
      expect(new TextEncoder().encode(section).length).toBeLessThanOrEqual(3_600);
    }
    expect(sections.join("\n")).toBe(COORDINATOR_SESSION_PROMPT);
  });

  it("denies mutating, shell, browser, web research, and native subagent tools while allowing read-only and T3 MCP tools", () => {
    for (const toolName of [
      "write_file",
      "edit_file",
      "Write",
      "Edit",
      "Bash",
      "run_command",
      "browser_open",
      "mcp__claude-in-chrome__navigate",
      "search_web",
      "WebSearch",
      "WebFetch",
      "read_url_content",
      "invoke_subagent",
      "run_workflow",
      "swarm",
      "Agent",
      "Task",
    ]) {
      expect(isCoordinatorToolDenied(toolName)).toBe(true);
      const reason = coordinatorDeniedToolReason(toolName);
      expect(reason).toContain("orchestrator_capabilities.defaultDelegateTarget");
      expect(reason).not.toMatch(VENDOR_OR_PROVIDER_PREFERENCE_PATTERN);
    }
    expect(coordinatorDeniedToolReason("search_web")).toContain('delegate_task(role="research")');

    for (const toolName of [
      "read_file",
      "Read",
      "Glob",
      "Grep",
      "ask_question",
      "update_steps",
      "mcp_t3-code_delegate_task",
      "mcp_t3-code_orchestrator_capabilities",
      "mcp__t3-code__delegate_task",
      "mcp__t3-code__t3_thread_read",
    ]) {
      expect(isCoordinatorToolDenied(toolName)).toBe(false);
    }
    expect(isCoordinatorT3McpToolName("mcp_t3-code_delegate_task")).toBe(true);
    expect(isCoordinatorT3McpToolName("mcp__t3-code__delegate_task")).toBe(true);
    expect(isCoordinatorT3McpToolName("read_file")).toBe(false);
  });

  it("emits bridge digest anchor only on worker wakeups and avoids double-anchoring", () => {
    expect(buildCoordinatorBridgeAnchorNote("普通用户消息")).toBeUndefined();
    expect(buildCoordinatorBridgeAnchorNote("Delegated task finished in child thread thr_1.")).toBe(
      COORDINATOR_BRIDGE_DIGEST_ANCHOR,
    );
    expect(
      buildCoordinatorBridgeAnchorNote(
        `Delegated task finished in child thread thr_1.\n\n${COORDINATOR_BRIDGE_DIGEST_ANCHOR}`,
      ),
    ).toBeUndefined();
  });

  it("renders a runnable standalone CJS hook script and hooks.json with PreToolUse + PreInvocation", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-native-coord-hook-"));
    try {
      const scriptPath = NodePath.join(dir, "coordinator-readonly-hook.cjs");
      await NodeFSP.writeFile(scriptPath, renderAntigravityCoordinatorHookScript(), "utf8");

      const runHook = (payload: Record<string, unknown>): GuardResult => {
        const proc = NodeChildProcess.spawnSync(process.execPath, [scriptPath], {
          input: JSON.stringify(payload),
          encoding: "utf8",
        });
        expect(proc.status).toBe(0);
        return JSON.parse(proc.stdout.trim()) as GuardResult;
      };

      expect(runHook({ hookEventName: "PreToolUse", toolCall: { name: "search_web" } })).toEqual(
        expect.objectContaining({ decision: "deny" }),
      );
      expect(runHook({ hookEventName: "PreToolUse", toolCall: { name: "write_file" } })).toEqual(
        expect.objectContaining({ decision: "deny" }),
      );
      expect(runHook({ hookEventName: "PreToolUse", toolCall: { name: "browser_open" } })).toEqual(
        expect.objectContaining({ decision: "deny" }),
      );
      expect(
        runHook({ hookEventName: "PreToolUse", toolCall: { name: "invoke_subagent" } }),
      ).toEqual(expect.objectContaining({ decision: "deny" }));
      expect(
        runHook({ hookEventName: "PreToolUse", toolCall: { name: "mcp_t3-code_delegate_task" } }),
      ).toEqual({ decision: "allow" });
      expect(runHook({ hookEventName: "PreToolUse", toolCall: { name: "read_file" } })).toEqual({
        decision: "allow",
      });

      // Skips duplicate wakeup injection when Layer A already placed the anchor in the prompt.
      expect(
        runHook({
          hookEventName: "PreInvocation",
          conversationId: "conv-layer-a",
          artifactDirectoryPath: dir,
          invocationNum: 0,
          initialNumSteps: 4,
          lastUserInput: `Delegated task finished.\n\n${COORDINATOR_BRIDGE_DIGEST_ANCHOR}`,
        }),
      ).toEqual({});

      // Arms and injects once after a mid-turn t3_thread_read call.
      expect(
        runHook({
          hookEventName: "PreInvocation",
          conversationId: "conv-read",
          artifactDirectoryPath: dir,
          invocationNum: 0,
          initialNumSteps: 5,
          lastUserInput: "看看进度",
        }),
      ).toEqual({});
      expect(
        runHook({
          hookEventName: "PreToolUse",
          conversationId: "conv-read",
          artifactDirectoryPath: dir,
          toolCall: { name: "mcp_t3-code_t3_thread_read" },
        }),
      ).toEqual({ decision: "allow" });
      expect(
        runHook({
          hookEventName: "PreInvocation",
          conversationId: "conv-read",
          artifactDirectoryPath: dir,
          invocationNum: 1,
          initialNumSteps: 5,
          lastUserInput: "看看进度",
        }).injectSteps?.[0]?.systemMessage?.systemMessage,
      ).toBe(COORDINATOR_BRIDGE_DIGEST_ANCHOR);

      const hooks = JSON.parse(buildAntigravityCoordinatorHooksJson("node hook.cjs")) as Record<
        string,
        Record<string, unknown>
      >;
      expect(hooks["t3-coordinator-readonly"]).toMatchObject({
        enabled: true,
        PreInvocation: [{ type: "command", command: "node hook.cjs", timeout: 10 }],
        PreToolUse: [
          { matcher: "*", hooks: [{ type: "command", command: "node hook.cjs", timeout: 10 }] },
        ],
      });
      expect(hooks["t3-coordinator-readonly"]?.SessionStart).toBeUndefined();
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });
});
