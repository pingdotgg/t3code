// oxlint-disable effecttsgo/node-builtin-import -- Tests the standalone Node CJS hook script directly with temporary scratch state directories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { describe, expect, it } from "vite-plus/test";

interface GuardResult {
  readonly decision?: "allow" | "deny";
  readonly reason?: string;
  readonly injectSteps?: ReadonlyArray<{
    readonly systemMessage?: { readonly systemMessage?: string };
  }>;
  readonly terminationBehavior?: string;
}

interface GuardModule {
  readonly BRIDGE_DIGEST_ANCHOR: string;
  readonly COORDINATOR_SESSION_PROMPT: string;
  readonly handlePayload: (payload: Record<string, unknown>) => GuardResult;
  readonly isToolDenied: (rawName: string) => boolean;
  readonly isWebResearchToolDenied: (rawName: string) => boolean;
  readonly isWorkerReadToolCall: (toolCall: unknown) => boolean;
  readonly isWorkerWakeupInput: (rawInput: unknown) => boolean;
}

const guard: GuardModule = NodeModule.createRequire(import.meta.url)(
  "./antigravity-readonly-guard.cjs",
);

const VENDOR_OR_PROVIDER_PREFERENCE_PATTERN =
  /\b(antigravity|codex|openai|gemini|claude)\b|separate-quota|quota pool|best-effort/i;

async function withTempArtifactDir(run: (artifactDir: string) => void | Promise<void>) {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-coord-guard-"));
  try {
    await run(dir);
  } finally {
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
}

describe("antigravity-readonly-guard", () => {
  describe("provider-agnostic Coordinator architecture rules", () => {
    it("keeps core architecture rules while removing hardcoded provider preferences", () => {
      const prompt = guard.COORDINATOR_SESSION_PROMPT;

      // Core provider-agnostic architecture rules remain intact.
      expect(prompt).toContain("[Project Coordinator Mode - Hard Read-Only]");
      expect(prompt).toContain("web search/fetch tools");
      expect(prompt).toContain("lightweight `read_file` on 1-2 known-path files");
      expect(prompt).toContain('delegate_task(role="research")');
      expect(prompt).toContain(">2-3 files");
      expect(prompt).not.toContain("inspect code/files read-only, search,");
      expect(prompt).not.toContain("research requiring shell/writes");
      expect(prompt).toContain("orchestrator_capabilities");
      expect(prompt).toContain("defaultDelegateTarget");
      expect(prompt).toContain("NEVER dispatch back to this read-only Coordinator instance");
      expect(prompt).toContain('Default to `isolation: "shared"`');
      expect(prompt).toContain("workspace.folders");
      expect(prompt).toContain("avoid multiplying cold Worker threads");
      expect(prompt).toContain("Non-git workspace handling");
      expect(prompt).toContain("Naming:");
      expect(prompt).toContain("Reuse before spawn:");
      expect(prompt).toContain("cache TTL varies by provider");
      expect(prompt).toContain("T3 injects the worker protocol by role");
      expect(prompt).not.toMatch(/Worker return contract|技术附录|request_user_input/);
      expect(prompt).toMatch(/15\..*`delegate_task`.*verbatim.*`userRequest`/);
      expect(prompt).toMatch(/short confirmation.*original request.*attachment paths/);
      expect(prompt).toMatch(/substantive `t3_thread_send`.*quote.*before your brief/);
      expect(prompt).toContain("Bridge reporting");
      expect(prompt).toContain("Acceptance sanity-check");
      expect(prompt).toContain("Option cards:");
      expect(prompt).toContain("Cloud-first offloading for heavy work:");

      // Hardcoded provider routing / vendor-specific cache assumptions are stripped.
      expect(prompt).not.toMatch(VENDOR_OR_PROVIDER_PREFERENCE_PATTERN);
      expect(guard.BRIDGE_DIGEST_ANCHOR).not.toMatch(VENDOR_OR_PROVIDER_PREFERENCE_PATTERN);
    });

    it("injects the session prompt on SessionStart", () => {
      const res = guard.handlePayload({ hookEventName: "SessionStart" });
      expect(res.injectSteps?.[0]?.systemMessage?.systemMessage).toBe(
        guard.COORDINATOR_SESSION_PROMPT,
      );
    });
  });

  describe("PreToolUse read-only lock", () => {
    it("blocks mutating, shell, native subagent, and browser tools with a provider-agnostic reason", () => {
      for (const toolName of [
        "write_file",
        "edit_file",
        "run_command",
        "invoke_subagent",
        "browser_open",
      ]) {
        expect(guard.isToolDenied(toolName)).toBe(true);
        const res = guard.handlePayload({
          hookEventName: "PreToolUse",
          toolCall: { name: toolName },
        });
        expect(res.decision).toBe("deny");
        expect(res.reason).toContain("orchestrator_capabilities.defaultDelegateTarget");
        expect(res.reason).not.toMatch(VENDOR_OR_PROVIDER_PREFERENCE_PATTERN);
      }
    });

    it("blocks web search and URL fetch tools and directs Coordinator to delegate_task(role=research)", () => {
      for (const toolName of [
        "search_web",
        "SEARCH_WEB",
        "search_web_v2",
        "web_search",
        "WebSearch",
        "web_search_exa",
        "web_fetch",
        "WebFetch",
        "web_fetch_page",
        "fetch_url",
        "fetch_url_content",
        "read_url_content",
        "read_url_content_chunk",
        "read_url",
        "web_read",
      ]) {
        expect(guard.isWebResearchToolDenied(toolName)).toBe(true);
        expect(guard.isToolDenied(toolName)).toBe(true);
        const res = guard.handlePayload({
          hookEventName: "PreToolUse",
          toolCall: { name: toolName },
        });
        expect(res.decision).toBe("deny");
        expect(res.reason).toContain('delegate_task(role="research")');
        expect(res.reason).toContain("orchestrator_capabilities.defaultDelegateTarget");
        expect(res.reason).not.toMatch(VENDOR_OR_PROVIDER_PREFERENCE_PATTERN);
      }
    });

    it("allows read-only tools, Coordinator utilities, and T3 Code MCP tools", () => {
      for (const toolName of [
        "read_file",
        "mcp_t3-code_delegate_task",
        "mcp_t3-code_orchestrator_capabilities",
        "mcp_t3-code_t3_thread_read",
        "mcp_t3-code_t3_thread_search",
        "t3_thread_read",
        "t3_thread_search",
        "tool_search",
        "tool_call",
        "update_steps",
        "ask_question",
        "list_resources",
        "read_resource",
        "call_mcp_tool",
      ]) {
        expect(guard.isWebResearchToolDenied(toolName)).toBe(false);
        expect(guard.isToolDenied(toolName)).toBe(false);
        const res = guard.handlePayload({
          hookEventName: "PreToolUse",
          toolCall: { name: toolName },
        });
        expect(res.decision).toBe("allow");
      }
    });

    it("executes cleanly as a standalone Node CLI hook over stdin/stdout", () => {
      const scriptPath = NodePath.resolve(
        NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
        "./antigravity-readonly-guard.cjs",
      );
      const runHook = (payload: Record<string, unknown>): GuardResult => {
        const proc = NodeChildProcess.spawnSync(process.execPath, [scriptPath], {
          input: JSON.stringify(payload),
          encoding: "utf8",
        });
        expect(proc.status).toBe(0);
        return JSON.parse(proc.stdout.trim()) as GuardResult;
      };

      const denied = runHook({
        hookEventName: "PreToolUse",
        toolCall: { name: "search_web" },
      });
      expect(denied.decision).toBe("deny");
      expect(denied.reason).toContain('delegate_task(role="research")');

      const allowed = runHook({
        hookEventName: "PreToolUse",
        toolCall: { name: "read_file" },
      });
      expect(allowed.decision).toBe("allow");
    });
  });

  describe("PreInvocation bridge anchor", () => {
    it("deduplicates per turn, isolates conversations, and handles reused step index after Stop", async () => {
      await withTempArtifactDir((artifactDirectoryPath) => {
        const wakeupA = "Delegated task finished in child thread thr_1.";
        const wakeupB = "Delegated task finished in child thread thr_2.";

        const first = guard.handlePayload({
          hookEventName: "PreInvocation",
          conversationId: "conv-a",
          artifactDirectoryPath,
          invocationNum: 0,
          initialNumSteps: 10,
          lastUserInput: wakeupA,
        });
        expect(first.injectSteps?.[0]?.systemMessage?.systemMessage).toBe(
          guard.BRIDGE_DIGEST_ANCHOR,
        );

        // Same conversation + same step + same wakeup input -> no duplicate anchor.
        const duplicate = guard.handlePayload({
          hookEventName: "PreInvocation",
          conversationId: "conv-a",
          artifactDirectoryPath,
          invocationNum: 0,
          initialNumSteps: 10,
          lastUserInput: wakeupA,
        });
        expect(duplicate).toEqual({});

        // Different conversation sharing artifactDirectoryPath -> independent state.
        const otherConv = guard.handlePayload({
          hookEventName: "PreInvocation",
          conversationId: "conv-b",
          artifactDirectoryPath,
          invocationNum: 0,
          initialNumSteps: 10,
          lastUserInput: wakeupA,
        });
        expect(otherConv.injectSteps?.[0]?.systemMessage?.systemMessage).toBe(
          guard.BRIDGE_DIGEST_ANCHOR,
        );

        // Reused step index after Stop with a new wakeup input -> injects anchor again.
        const afterStop = guard.handlePayload({
          hookEventName: "PreInvocation",
          conversationId: "conv-a",
          artifactDirectoryPath,
          invocationNum: 0,
          initialNumSteps: 10,
          lastUserInput: wakeupB,
        });
        expect(afterStop.injectSteps?.[0]?.systemMessage?.systemMessage).toBe(
          guard.BRIDGE_DIGEST_ANCHOR,
        );
      });
    });

    it("arms bridge digest once on worker read tool call and skips if turn was already anchored", async () => {
      await withTempArtifactDir((artifactDirectoryPath) => {
        // Normal user turn (not a worker wakeup).
        expect(
          guard.handlePayload({
            hookEventName: "PreInvocation",
            conversationId: "conv-read",
            artifactDirectoryPath,
            invocationNum: 0,
            initialNumSteps: 20,
            lastUserInput: "帮我看看进度",
          }),
        ).toEqual({});

        // Reading a child thread arms the digest anchor.
        const readRes = guard.handlePayload({
          hookEventName: "PreToolUse",
          conversationId: "conv-read",
          artifactDirectoryPath,
          toolCall: { name: "tool_call", args: { name: "t3_thread_read" } },
        });
        expect(readRes.decision).toBe("allow");

        // Next invocation within the same turn injects the bridge anchor once.
        const anchored = guard.handlePayload({
          hookEventName: "PreInvocation",
          conversationId: "conv-read",
          artifactDirectoryPath,
          invocationNum: 1,
          initialNumSteps: 20,
          lastUserInput: "帮我看看进度",
        });
        expect(anchored.injectSteps?.[0]?.systemMessage?.systemMessage).toBe(
          guard.BRIDGE_DIGEST_ANCHOR,
        );

        // Another worker read in the same already-anchored turn does not re-inject.
        guard.handlePayload({
          hookEventName: "PreToolUse",
          conversationId: "conv-read",
          artifactDirectoryPath,
          toolCall: { name: "mcp_t3-code_task_status" },
        });
        expect(
          guard.handlePayload({
            hookEventName: "PreInvocation",
            conversationId: "conv-read",
            artifactDirectoryPath,
            invocationNum: 2,
            initialNumSteps: 20,
            lastUserInput: "帮我看看进度",
          }),
        ).toEqual({});
      });
    });
  });
});
