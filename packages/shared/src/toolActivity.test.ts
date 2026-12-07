import { describe, expect, it } from "vite-plus/test";

import {
  classifyToolActivity,
  formatSearchToolLabel,
  mergeToolActivityData,
} from "./toolActivity.ts";
import { formatSearchToolLabel as formatSearchToolLabelCopy } from "./toolActivityCopy.ts";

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

  it("labels a search with a file filter by its query", () => {
    for (const format of [formatSearchToolLabel, formatSearchToolLabelCopy]) {
      expect(format({ input: { pattern: "handleAuth", glob: "*.tsx" } })).toBe(
        "Searched handleAuth",
      );
      expect(format({ input: { pattern: "TODO", include: "*.ts" } })).toBe("Searched TODO");
      expect(format({ input: { glob: "*.tsx" } })).toBe("Searched files *.tsx");
    }
  });
});
