import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  bindingLimitWindow,
  contextRows,
  contextUsedTokens,
  countFileReads,
  limitLevel,
} from "./contextBreakdown.logic";

function tool(toolName: string, input: Record<string, unknown>): OrchestrationV2TurnItem {
  return { type: "dynamic_tool", toolName, input } as unknown as OrchestrationV2TurnItem;
}

describe("contextRows", () => {
  it("rounds the percent of the window to one decimal", () => {
    const rows = contextRows(
      [{ id: "messages", name: "Messages", tokens: 137_200, kind: "used" }],
      400_000,
    );
    expect(rows[0]?.percent).toBe(34.3);
  });

  it("gives deferred rows no percent and keeps SDK order", () => {
    const rows = contextRows(
      [
        { id: "a", name: "A", tokens: 100, kind: "used" },
        { id: "b", name: "B", tokens: 50, kind: "deferred" },
      ],
      1_000,
    );
    expect(rows.map((row) => row.id)).toEqual(["a", "b"]);
    expect(rows[1]?.percent).toBeNull();
  });
});

describe("countFileReads", () => {
  it("counts reads per path, most-read first, and ignores other tools", () => {
    const items = [
      tool("Read", { file_path: "a.ts" }),
      tool("Read", { file_path: "b.ts" }),
      tool("Read", { file_path: "a.ts" }),
      tool("Bash", { command: "ls" }),
    ];
    expect(countFileReads(items)).toEqual([
      { path: "a.ts", count: 2 },
      { path: "b.ts", count: 1 },
    ]);
  });

  it("normalises separators and surrounding space before counting", () => {
    const items = [
      tool("Read", { file_path: "C:\\repo\\a.ts" }),
      tool("Read", { file_path: " C:/repo/a.ts " }),
    ];
    expect(countFileReads(items)).toEqual([{ path: "C:/repo/a.ts", count: 2 }]);
  });

  it("keeps absolute paths as they are", () => {
    expect(countFileReads([tool("Read", { file_path: "/home/me/a.ts" })])).toEqual([
      { path: "/home/me/a.ts", count: 1 },
    ]);
  });

  it("ignores Grep and Glob items", () => {
    const items = [
      tool("Grep", { pattern: "x", path: "src" }),
      tool("Glob", { pattern: "**/*.ts", path: "src" }),
    ];
    expect(countFileReads(items)).toEqual([]);
  });
});

describe("contextUsedTokens", () => {
  it("sums rows that are neither free nor deferred", () => {
    const rows = contextRows(
      [
        { id: "a", name: "A", tokens: 100, kind: "used" },
        { id: "b", name: "B", tokens: 30, kind: "buffer" },
        { id: "c", name: "C", tokens: 700, kind: "free" },
        { id: "d", name: "D", tokens: 50, kind: "deferred" },
      ],
      1_000,
    );
    expect(contextUsedTokens(rows)).toBe(130);
  });
});

describe("bindingLimitWindow", () => {
  const window = (id: string, kind: "session" | "weekly", usedPercent: number) => ({
    id,
    kind,
    label: id,
    usedPercent,
  });

  it("follows whichever plan-wide window is closer to its limit", () => {
    const session = window("five_hour", "session", 42);
    const weekly = window("seven_day", "weekly", 39);
    expect(bindingLimitWindow([session, weekly])).toBe(session);
    expect(bindingLimitWindow([{ ...session, usedPercent: 10 }, weekly])?.id).toBe("seven_day");
  });

  it("ignores a model-scoped weekly window listed after the plan-wide one", () => {
    const session = window("five_hour", "session", 20);
    const weekly = window("seven_day", "weekly", 10);
    const scoped = window("weekly_fable", "weekly", 95);
    expect(bindingLimitWindow([session, weekly, scoped])).toBe(session);
  });
});

describe("limitLevel", () => {
  it("turns high at 75% and critical at 90%", () => {
    expect([74, 75, 89, 90].map(limitLevel)).toEqual(["normal", "high", "high", "critical"]);
  });
});
