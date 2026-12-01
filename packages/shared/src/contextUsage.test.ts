import { describe, expect, it } from "vite-plus/test";

import {
  contextUsageMarkdown,
  contextUsageTree,
  type ContextUsageNode,
  type ContextUsageReport,
} from "./contextUsage.ts";

const outline = (nodes: readonly ContextUsageNode[]): unknown =>
  nodes.map((node) =>
    node.children.length === 0
      ? [node.label, node.tokens]
      : [node.label, node.tokens, node.count, outline(node.children)],
  );

describe("contextUsageTree", () => {
  it("groups entries along their paths and sums each group, largest first", () => {
    const tree = contextUsageTree([
      { path: ["context7", "query-docs"], tokens: 1_000 },
      { path: ["linear", "create_issue"], tokens: 400 },
      { path: ["linear", "search"], tokens: 900 },
      { path: ["context7", "resolve"], tokens: 1_100 },
    ]);

    expect(outline(tree)).toEqual([
      [
        "context7",
        2_100,
        2,
        [
          ["resolve", 1_100],
          ["query-docs", 1_000],
        ],
      ],
      [
        "linear",
        1_300,
        2,
        [
          ["search", 900],
          ["create_issue", 400],
        ],
      ],
    ]);
  });

  it("opens straight onto the entries when every one shares a group", () => {
    const tree = contextUsageTree([
      { path: ["Project", "/repo/CLAUDE.md"], tokens: 1_358 },
      { path: ["Project", "/repo/AGENTS.md"], tokens: 6_100 },
    ]);

    expect(outline(tree)).toEqual([
      ["/repo/AGENTS.md", 6_100],
      ["/repo/CLAUDE.md", 1_358],
    ]);
  });
});

describe("contextUsageMarkdown", () => {
  const report: ContextUsageReport = {
    model: "claude-haiku-5-5",
    usedTokens: 30_000,
    maxTokens: 200_000,
    categories: [
      { label: "Messages", kind: "used", tokens: 25_000 },
      {
        label: "Skills",
        kind: "used",
        tokens: 4_000,
        entries: [
          { path: ["User settings", "review"], tokens: 3_000 },
          { path: ["acme", "lint"], tokens: 1_000 },
        ],
      },
      {
        label: "MCP tools",
        kind: "used",
        tokens: 1_000,
        deferredTokens: 5_000,
        entries: [
          { path: ["linear", "search"], tokens: 4_000 },
          { path: ["context7", "query-docs"], tokens: 2_000 },
        ],
      },
      { label: "System tools", kind: "used", tokens: 0, deferredTokens: 25_800 },
      { label: "Autocompact buffer", kind: "buffer", tokens: 20_000 },
      { label: "Free space", kind: "free", tokens: 150_000 },
    ],
  };
  const lines = contextUsageMarkdown(report).split("\n");

  it("sums up the window and where it compacts", () => {
    expect(lines[0]).toBe(
      "**Context** · Claude Haiku 5.5 · 30K of 200K used (15%) · auto-compacts at 180K",
    );
  });

  it("draws the window in order: in use, then free space, then the compaction buffer", () => {
    expect(contextUsageMarkdown(report)).toContain(
      [
        "```stacked-bar",
        "Messages: 25000",
        "Skills: 4000",
        "MCP tools (+5K on demand): 1000",
        "System tools (+25.8K on demand): 0",
        "Free space: 150000 [empty]",
        "Autocompact buffer: 20000 [reserved]",
        "```",
      ].join("\n"),
    );
  });

  it("breaks each category down along its paths", () => {
    expect(contextUsageMarkdown(report)).toContain(
      [
        "<details>\n<summary>Skills · 2 · 4K</summary>",
        "<details>\n<summary>User settings · 1 · 3K</summary>",
        "| Name | Tokens |\n| --- | ---: |\n| review | 3K |",
        "</details>",
      ].join("\n\n"),
    );
  });

  it("fills the rest of the window when the provider only knows its total", () => {
    expect(
      contextUsageMarkdown({
        usedTokens: 68_000,
        maxTokens: 272_000,
        categories: [{ label: "Used", kind: "used", tokens: 68_000 }],
      }),
    ).toBe(
      [
        "**Context** · 68K of 272K used (25%)",
        "",
        "```stacked-bar\nUsed: 68000\nFree space: 204000 [empty]\n```",
      ].join("\n"),
    );
  });
});
