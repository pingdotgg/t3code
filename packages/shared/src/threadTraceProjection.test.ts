import {
  NodeId,
  PlanId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  allocateThreadItemBudgets,
  classifyTraceItemAction,
  extractTraceCommandProgram,
  isTraceBookkeepingItem,
  projectThreadRecordsToTraceThread,
  projectTurnItemToTraceItem,
} from "./threadTraceProjection.ts";

const T0 = DateTime.makeUnsafe("2026-12-09T10:00:00.000Z");
const T1 = DateTime.makeUnsafe("2026-12-09T10:00:02.000Z");

function baseFields(ordinal: number) {
  return {
    id: TurnItemId.make(`item-${ordinal}`),
    threadId: ThreadId.make("thread-1"),
    runId: RunId.make("run-1"),
    nodeId: NodeId.make("node-1"),
    providerThreadId: ProviderThreadId.make("pt-1"),
    providerTurnId: ProviderTurnId.make("turn-1"),
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed" as const,
    title: null,
    startedAt: T0,
    completedAt: T1,
    updatedAt: T1,
  };
}

describe("extractTraceCommandProgram", () => {
  it("extracts direct, wrapped, env-prefixed, and chained command programs", () => {
    expect(extractTraceCommandProgram("git status --short")).toBe("git");
    expect(extractTraceCommandProgram("FOO=1 BAR=baz /usr/local/bin/rg 'needle' src")).toBe("rg");
    expect(extractTraceCommandProgram("cd apps/web && vp test run")).toBe("vp");
    expect(extractTraceCommandProgram("bash -lc 'env NODE_ENV=test pnpm vitest run'")).toBe("pnpm");
    expect(extractTraceCommandProgram("sudo -u root timeout 30s pytest -q")).toBe("pytest");
    expect(extractTraceCommandProgram("# comment\nexport X=1\ncargo test")).toBe("cargo");
    expect(extractTraceCommandProgram("powershell.exe -Command 'git diff'")).toBe("git");
  });
});

describe("isTraceBookkeepingItem", () => {
  it("hides workspace setup and plan items from tool-call counts but keeps real commands", () => {
    const command = (input: string): OrchestrationV2TurnItem => ({
      ...baseFields(1),
      type: "command_execution",
      input,
      output: "",
      exitCode: 0,
    });
    const plan: OrchestrationV2TurnItem = {
      ...baseFields(2),
      type: "todo_list",
      planId: PlanId.make("plan-1"),
      steps: [],
    };

    expect(isTraceBookkeepingItem(command("Preparing workspace"))).toBe(true);
    expect(isTraceBookkeepingItem(command("vp test run"))).toBe(false);
    expect(classifyTraceItemAction(plan)).toBe("assistant");
  });
});

describe("projectTurnItemToTraceItem", () => {
  it("strips command output bodies while preserving program, exit code, and failure flag", () => {
    const item: OrchestrationV2TurnItem = {
      ...baseFields(1),
      type: "command_execution",
      input: "cd apps/web && rg -n 'TODO' src/",
      output: "HUGE STDOUT BODY THAT MUST NEVER CROSS THE WIRE".repeat(200),
      exitCode: 1,
    };

    const projected = projectTurnItemToTraceItem(item);
    expect(projected.action).toBe("command");
    expect(projected.commandProgram).toBe("rg");
    expect(projected.exitCode).toBe(1);
    expect(projected.outputIndicatesFailure).toBe(true);
    expect("output" in projected).toBe(false);
    expect("input" in projected).toBe(false);
  });

  it("strips file_change diff bodies while keeping file paths and line counts", () => {
    const item: OrchestrationV2TurnItem = {
      ...baseFields(2),
      type: "file_change",
      fileName: "src/app.ts",
      additions: 14,
      deletions: 3,
      diffStr: "@@ -1,3 +1,14 @@ huge diff body",
      oldStr: "old content",
      newStr: "new content",
      changes: [{ path: "src/app.ts", operation: "update" }],
    };

    const projected = projectTurnItemToTraceItem(item);
    expect(projected.action).toBe("edit");
    expect(projected.filePaths).toEqual(["src/app.ts"]);
    expect(projected.additions).toBe(14);
    expect(projected.deletions).toBe(3);
    expect("diffStr" in projected).toBe(false);
    expect("oldStr" in projected).toBe(false);
    expect("newStr" in projected).toBe(false);
  });

  it("classifies Claude Skill invocations, file reads, web tools, and MCP tools accurately", () => {
    const skillItem: OrchestrationV2TurnItem = {
      ...baseFields(3),
      type: "dynamic_tool",
      toolName: "Skill",
      input: { skill: "systematic-debugging", args: "trace bug" },
      output: { content: "loaded skill prompt body" },
    };
    const projectedSkill = projectTurnItemToTraceItem(skillItem);
    expect(projectedSkill.action).toBe("skill");
    expect(projectedSkill.skillName).toBe("systematic-debugging");
    expect(projectedSkill.title).toBe("Skill: systematic-debugging");
    expect("output" in projectedSkill).toBe(false);

    const readItem: OrchestrationV2TurnItem = {
      ...baseFields(4),
      type: "dynamic_tool",
      toolName: "Read",
      input: { file_path: "apps/web/src/App.tsx" },
      output: "file contents body",
    };
    const projectedRead = projectTurnItemToTraceItem(readItem);
    expect(projectedRead.action).toBe("read");
    expect(projectedRead.filePaths).toEqual(["apps/web/src/App.tsx"]);

    const mcpItem: OrchestrationV2TurnItem = {
      ...baseFields(5),
      type: "dynamic_tool",
      toolName: "mcp__github__list_pull_requests",
      toolSource: { key: "github", name: "GitHub", kind: "integration" },
      input: { repo: "t3code" },
      output: { isError: true, content: "rate limit" },
    };
    const projectedMcp = projectTurnItemToTraceItem(mcpItem);
    expect(projectedMcp.action).toBe("mcp");
    expect(projectedMcp.toolSourceName).toBe("GitHub");
    expect(projectedMcp.outputIndicatesFailure).toBe(true);

    const webFetchItem: OrchestrationV2TurnItem = {
      ...baseFields(6),
      type: "dynamic_tool",
      toolName: "WebFetch",
      input: { url: "https://example.com" },
    };
    expect(classifyTraceItemAction(webFetchItem)).toBe("web");
  });

  it("omits subagent prompts/results and preserves request ids and compaction counts", () => {
    const subagentItem: OrchestrationV2TurnItem = {
      ...baseFields(7),
      type: "subagent",
      subagentId: NodeId.make("sub-1"),
      origin: "app_owned",
      driver: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claude"),
      childThreadId: ThreadId.make("thread-child"),
      prompt: "huge prompt",
      result: "huge result",
    };
    const projectedSub = projectTurnItemToTraceItem(subagentItem);
    expect(projectedSub.action).toBe("subagent");
    expect(projectedSub.subagentId).toBe("sub-1");
    expect(projectedSub.childThreadId).toBe("thread-child");
    expect("prompt" in projectedSub).toBe(false);
    expect("result" in projectedSub).toBe(false);

    const approvalItem: OrchestrationV2TurnItem = {
      ...baseFields(8),
      type: "approval_request",
      requestId: RuntimeRequestId.make("req-1"),
      requestKind: "command",
      prompt: "Run rm?",
    };
    const projectedApproval = projectTurnItemToTraceItem(approvalItem);
    expect(projectedApproval.action).toBe("approval");
    expect(projectedApproval.requestId).toBe("req-1");
    expect("prompt" in projectedApproval).toBe(false);

    const compactionItem: OrchestrationV2TurnItem = {
      ...baseFields(9),
      type: "compaction",
      driver: ProviderDriverKind.make("claudeAgent"),
      beforeTokenCount: 180_000,
      afterTokenCount: 42_000,
      summary: "long summary body",
    };
    const projectedCompaction = projectTurnItemToTraceItem(compactionItem);
    expect(projectedCompaction.action).toBe("compaction");
    expect(projectedCompaction.beforeTokenCount).toBe(180_000);
    expect(projectedCompaction.afterTokenCount).toBe(42_000);
    expect("summary" in projectedCompaction).toBe(false);
  });

  it("classifies cross-provider dynamic tools, extracts PascalCase paths, and excludes TodoWrite from tool calls", () => {
    const editTool: OrchestrationV2TurnItem = {
      ...baseFields(10),
      type: "dynamic_tool",
      toolName: "StrReplace",
      input: { TargetFile: "apps/web/src/App.tsx" },
    };
    const projectedEdit = projectTurnItemToTraceItem(editTool);
    expect(projectedEdit.action).toBe("edit");
    expect(projectedEdit.filePaths).toEqual(["apps/web/src/App.tsx"]);

    const viewTool: OrchestrationV2TurnItem = {
      ...baseFields(11),
      type: "dynamic_tool",
      toolName: "view_file",
      input: { AbsolutePath: "/repo/packages/shared/src/index.ts" },
    };
    const projectedView = projectTurnItemToTraceItem(viewTool);
    expect(projectedView.action).toBe("read");
    expect(projectedView.filePaths).toEqual(["/repo/packages/shared/src/index.ts"]);

    const grepTool: OrchestrationV2TurnItem = {
      ...baseFields(12),
      type: "dynamic_tool",
      toolName: "grep_search",
      input: { Query: "subagent" },
    };
    expect(classifyTraceItemAction(grepTool)).toBe("search");

    const runTool: OrchestrationV2TurnItem = {
      ...baseFields(13),
      type: "dynamic_tool",
      toolName: "run_command",
      input: { CommandLine: "pnpm test" },
    };
    expect(classifyTraceItemAction(runTool)).toBe("command");

    const todoTool: OrchestrationV2TurnItem = {
      ...baseFields(14),
      type: "dynamic_tool",
      toolName: "TodoWrite",
      input: { todos: [] },
    };
    expect(classifyTraceItemAction(todoTool)).toBe("assistant");
  });

  it("allocates item budgets fairly across threads and prioritizes tool items under truncation", () => {
    // Huge root + 4 subagents: water-filling gives every subagent its full demand instead of starving them.
    const budgets = allocateThreadItemBudgets([1500, 1500, 1500, 200, 200], 4000, 1500);
    expect(budgets.reduce((sum, n) => sum + n, 0)).toBe(4000);
    expect(budgets[3]).toBe(200);
    expect(budgets[4]).toBe(200);
    expect(budgets[0]).toBe(1200);
    expect(budgets[1]).toBe(1200);
    expect(budgets[2]).toBe(1200);

    // Under tight itemBudget, tool items survive ahead of verbose reasoning items.
    const thread = projectThreadRecordsToTraceThread({
      thread: {
        id: ThreadId.make("thread-1"),
        title: "Worker",
        modelSelection: {
          instanceId: ProviderInstanceId.make("claude"),
          model: "claude-sonnet-4-6",
        },
        providerInstanceId: ProviderInstanceId.make("claude"),
        activeProviderThreadId: null,
        createdAt: T0,
        updatedAt: T1,
      },
      parentThreadId: null,
      parentSubagentId: null,
      depth: 1,
      runs: [],
      nodes: [],
      subagents: [],
      providerTurns: [],
      runtimeRequests: [],
      turnItems: [
        {
          ...baseFields(1),
          type: "dynamic_tool",
          toolName: "Read",
          input: { file_path: "a.ts" },
        },
        {
          ...baseFields(2),
          type: "reasoning",
          text: "long thought 1",
          streaming: false,
        },
        {
          ...baseFields(3),
          type: "reasoning",
          text: "long thought 2",
          streaming: false,
        },
      ],
      itemBudget: 2,
    });
    expect(thread.itemsTruncated).toBe(true);
    expect(thread.items.map((item) => item.action)).toEqual(["read", "reasoning"]);

    // itemBudget === 0 produces an empty array (never JS slice(-0) bug).
    const zero = projectThreadRecordsToTraceThread({
      thread: {
        id: ThreadId.make("thread-1"),
        title: "Worker",
        modelSelection: {
          instanceId: ProviderInstanceId.make("claude"),
          model: "claude-sonnet-4-6",
        },
        providerInstanceId: ProviderInstanceId.make("claude"),
        activeProviderThreadId: null,
        createdAt: T0,
        updatedAt: T1,
      },
      parentThreadId: null,
      parentSubagentId: null,
      depth: 1,
      runs: [],
      nodes: [],
      subagents: [],
      providerTurns: [],
      runtimeRequests: [],
      turnItems: [
        {
          ...baseFields(1),
          type: "dynamic_tool",
          toolName: "Read",
          input: { file_path: "a.ts" },
        },
      ],
      itemBudget: 0,
    });
    expect(zero.items).toEqual([]);
    expect(zero.itemsTruncated).toBe(true);
  });
});
