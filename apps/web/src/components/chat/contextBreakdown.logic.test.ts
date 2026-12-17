import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { contextRows, countFileReads } from "./contextBreakdown.logic";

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
});
