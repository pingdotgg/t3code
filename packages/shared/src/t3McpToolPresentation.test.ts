import { describe, expect, it } from "vite-plus/test";

import {
  T3_MCP_TOOL_NAMES,
  resolveT3McpSummaryAction,
  resolveT3McpToolPresentation,
  unwrapT3ToolCallProxy,
} from "./t3McpToolPresentation.ts";

describe("resolveT3McpToolPresentation", () => {
  it("recognizes every T3 tool across provider prefixes and completion suffixes", () => {
    for (const tool of T3_MCP_TOOL_NAMES) {
      const presentation = resolveT3McpToolPresentation(tool);
      for (const prefix of [
        "mcp__t3-code__",
        "mcp__t3_code__",
        "mcp__t3code__",
        "T3-code.",
        "t3code.",
        "t3-code-direct.",
        "mcp__t3_code_direct__",
        "t3_code/",
        "t3code:",
        "mcp_t3-code_",
        "T3 Code ",
        "t3-code · ",
      ]) {
        expect(resolveT3McpToolPresentation(`${prefix}${tool} completed`), tool).toEqual(
          presentation,
        );
      }
      expect(resolveT3McpToolPresentation(`mcp__another-server__${tool}`), tool).toBeNull();
    }
  });
});

describe("resolveT3McpSummaryAction", () => {
  it("summarizes an action tool by the action each call ran", () => {
    expect(resolveT3McpSummaryAction("mcp__t3-code__t3_queue", { action: "list" })).toBe(
      "queue-list",
    );
    expect(resolveT3McpSummaryAction("t3_queue", { action: "edit" })).toBe("queue-edit");
    expect(resolveT3McpSummaryAction("t3_thread_transfer", { action: "status" })).toBe(
      "thread-transfers",
    );
    expect(resolveT3McpSummaryAction("t3_thread_configure", {})).toBe("thread-configuration");
    expect(
      resolveT3McpSummaryAction("t3_thread_configure", {
        toolName: "t3_thread_configure",
        args: { modelSelection: { provider: "codex", model: "gpt-5" } },
      }),
    ).toBe("thread-configure");
    expect(resolveT3McpSummaryAction("schedule_task", { scheduledTaskId: "task-1" })).toBe(
      "schedule-update",
    );
    expect(resolveT3McpSummaryAction("delegate_task", { task: "x" })).toBe("delegate");
  });
});

describe("unwrapT3ToolCallProxy", () => {
  it("unwraps T3 deferred-proxy calls across provider naming formats and ignores non-T3 tools", () => {
    expect(
      unwrapT3ToolCallProxy({
        serverName: "t3-code",
        toolName: "tool_call",
        args: { name: "html_render", arguments: { title: "Chart", height: 400 } },
      }),
    ).toEqual({ toolName: "html_render", args: { title: "Chart", height: 400 } });
    expect(
      unwrapT3ToolCallProxy({
        toolName: "t3-code-0123456789abcdef_tool_call",
        args: { name: "mcp__t3-code__preview_open", arguments: '{"url":"http://localhost:3000"}' },
      }),
    ).toEqual({ toolName: "preview_open", args: { url: "http://localhost:3000" } });
    expect(
      unwrapT3ToolCallProxy({
        toolName: "mcp__t3-code__tool_call",
        args: { arguments: { name: "t3_thread_wait", arguments: { taskId: "1" } } },
      }),
    ).toEqual({ toolName: "t3_thread_wait", args: { taskId: "1" } });
    expect(
      unwrapT3ToolCallProxy({
        serverName: "other-mcp",
        toolName: "tool_call",
        args: { name: "html_render", arguments: {} },
      }),
    ).toBeUndefined();
    expect(
      unwrapT3ToolCallProxy({
        serverName: "t3-code",
        toolName: "tool_call",
        args: { name: "t3-code-0123456789abcdef_tool_call", arguments: {} },
      }),
    ).toBeUndefined();
  });
});
