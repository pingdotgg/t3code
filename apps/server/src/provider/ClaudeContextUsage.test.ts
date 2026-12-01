import type { SDKContextUsage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vite-plus/test";

import { claudeContextUsageReport } from "./ClaudeContextUsage.ts";

// Trimmed from a Claude Code 2.1.332 `/context` reply.
const usage: SDKContextUsage = {
  model: "claude-opus-5-5",
  total_tokens: 276_226,
  raw_max_tokens: 1_000_000,
  percentage: 28,
  categories: [
    { name: "System prompt", tokens: 6_412, kind: "used" },
    { name: "MCP tools", tokens: 2_168, kind: "used" },
    { name: "MCP tools (deferred)", tokens: 44_275, kind: "deferred" },
    { name: "System tools (deferred)", tokens: 25_800, kind: "deferred" },
    { name: "Memory files", tokens: 9_782, kind: "used" },
    { name: "Custom agents", tokens: 0, kind: "used" },
    { name: "Skills", tokens: 7_603, kind: "used" },
    { name: "Messages", tokens: 231_453, kind: "used" },
    { name: "Autocompact buffer", tokens: 33_000, kind: "buffer" },
    { name: "Free space", tokens: 690_774, kind: "free" },
  ],
  mcp_tools: [
    { name: "mcp__context7__query-docs", server_name: "context7", tokens: 1_000 },
    { name: "mcp__t3-code__html_render", server_name: "t3-code", tokens: 695 },
  ],
  memory_files: [{ path: "/repo/CLAUDE.md", type: "Project", tokens: 1_358 }],
  agents: [],
  skills: [
    { name: "browser-use", source: "userSettings", tokens: 43 },
    { name: "dataviz", source: "built-in", tokens: 480 },
    {
      name: "mattpocock-skills:tdd",
      source: "plugin",
      plugin_name: "mattpocock-skills",
      tokens: 60,
    },
  ],
};

describe("claudeContextUsageReport", () => {
  it("maps the report onto provider-neutral categories", () => {
    const report = claudeContextUsageReport(usage);

    expect(report).toMatchObject({
      model: "claude-opus-5-5",
      usedTokens: 276_226,
      maxTokens: 1_000_000,
    });
    expect(
      report?.categories.map(({ label, kind, tokens, deferredTokens }) => ({
        label,
        kind,
        tokens,
        deferredTokens,
      })),
    ).toEqual([
      { label: "System prompt", kind: "used", tokens: 6_412, deferredTokens: undefined },
      { label: "MCP tools", kind: "used", tokens: 2_168, deferredTokens: 44_275 },
      { label: "System tools", kind: "used", tokens: 0, deferredTokens: 25_800 },
      { label: "Memory files", kind: "used", tokens: 9_782, deferredTokens: undefined },
      { label: "Skills", kind: "used", tokens: 7_603, deferredTokens: undefined },
      { label: "Messages", kind: "used", tokens: 231_453, deferredTokens: undefined },
      { label: "Autocompact buffer", kind: "buffer", tokens: 33_000, deferredTokens: undefined },
      { label: "Free space", kind: "free", tokens: 690_774, deferredTokens: undefined },
    ]);
  });

  it("breaks each category down along a path from its source to the entry", () => {
    const entries = new Map(
      claudeContextUsageReport(usage)?.categories.map((category) => [
        category.label,
        category.entries,
      ]),
    );

    expect(entries.get("MCP tools")).toEqual([
      { path: ["context7", "query-docs"], tokens: 1_000 },
      { path: ["t3-code", "html_render"], tokens: 695 },
    ]);
    expect(entries.get("Memory files")).toEqual([
      { path: ["Project", "/repo/CLAUDE.md"], tokens: 1_358 },
    ]);
    expect(entries.get("Skills")).toEqual([
      { path: ["User settings", "browser-use"], tokens: 43 },
      { path: ["Built-in", "dataviz"], tokens: 480 },
      { path: ["mattpocock-skills", "mattpocock-skills:tdd"], tokens: 60 },
    ]);
    expect(entries.get("Messages")).toBeUndefined();
  });

  it("ignores replies without the structured twin", () => {
    expect(claudeContextUsageReport(undefined)).toBeUndefined();
  });
});
