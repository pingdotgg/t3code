import { describe, expect, it } from "vite-plus/test";

import {
  classifyToolActivity,
  describeDynamicToolTitle,
  mergeToolActivityData,
} from "./toolActivity.ts";

describe("toolActivity", () => {
  it("classifies from kind and toolName without sniffing titles", () => {
    expect(classifyToolActivity({ data: { kind: "read" } })).toBe("read");
    expect(classifyToolActivity({ data: { toolName: "Grep" } })).toBe("search");
    expect(classifyToolActivity({ data: { toolName: "Read" } })).toBe("read");
    for (const toolName of ["github.read_file", "mongodb.find", "mcp__github__read_file"]) {
      expect(classifyToolActivity({ data: { toolName } })).toBe("other");
    }
    expect(classifyToolActivity({ title: "Find", data: {} })).toBe("other");
  });

  it("keeps the previous rawInput when a later update is empty and replaces it otherwise", () => {
    expect(
      mergeToolActivityData({ rawInput: { path: "src/a.ts" } }, { rawInput: {}, kind: "read" }),
    ).toEqual({
      rawInput: { path: "src/a.ts" },
      kind: "read",
    });
    expect(
      mergeToolActivityData({ rawInput: { path: "src/a.ts" } }, { rawInput: { startLine: 4 } }),
    ).toEqual({ rawInput: { startLine: 4 } });
  });

  it("maps persisted English REPL fallback titles back to translatable kinds", () => {
    const summarizedInput = { summary: '{"code":"const app = await sky.app(', truncated: true };
    expect(describeDynamicToolTitle("js", summarizedInput, "Computer use")).toEqual({
      kind: "computer-use",
    });
    expect(describeDynamicToolTitle("node_repl.js", {}, "Run JavaScript")).toEqual({
      kind: "run-javascript",
    });
  });
});
