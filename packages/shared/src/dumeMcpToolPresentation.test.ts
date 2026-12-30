import { describe, expect, it } from "vite-plus/test";

import {
  DUME_MCP_TOOL_NAMES,
  resolveDumeMcpSummaryAction,
  resolveDumeMcpToolPresentation,
} from "./dumeMcpToolPresentation.ts";

describe("resolveDumeMcpToolPresentation", () => {
  it("recognizes every Dum-E tool across provider prefixes and completion suffixes", () => {
    for (const tool of DUME_MCP_TOOL_NAMES) {
      const presentation = resolveDumeMcpToolPresentation(tool);
      for (const prefix of [
        "mcp__dume__",
        "mcp__dume__",
        "mcp__dume__",
        "Dum-E-code.",
        "dume.",
        "dume-direct.",
        "mcp__dume_direct__",
        "dume/",
        "dume:",
        "mcp_dume_",
        "Dum-E ",
        "dume · ",
      ]) {
        expect(resolveDumeMcpToolPresentation(`${prefix}${tool} completed`), tool).toEqual(
          presentation,
        );
      }
      expect(resolveDumeMcpToolPresentation(`mcp__another-server__${tool}`), tool).toBeNull();
    }
  });
});

describe("resolveDumeMcpSummaryAction", () => {
  it("summarizes an action tool by the action each call ran", () => {
    expect(resolveDumeMcpSummaryAction("mcp__dume__dume_queue", { action: "list" })).toBe(
      "queue-list",
    );
    expect(resolveDumeMcpSummaryAction("dume_queue", { action: "edit" })).toBe("queue-edit");
    expect(resolveDumeMcpSummaryAction("dume_thread_transfer", { action: "status" })).toBe(
      "thread-transfers",
    );
    expect(resolveDumeMcpSummaryAction("dume_thread_configure", {})).toBe("thread-configuration");
    expect(
      resolveDumeMcpSummaryAction("dume_thread_configure", {
        toolName: "dume_thread_configure",
        args: { modelSelection: { provider: "codex", model: "gpt-5" } },
      }),
    ).toBe("thread-configure");
    expect(resolveDumeMcpSummaryAction("schedule_task", { scheduledTaskId: "task-1" })).toBe(
      "schedule-update",
    );
    expect(resolveDumeMcpSummaryAction("delegate_task", { task: "x" })).toBe("delegate");
  });
});
