import { RunId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  isAssistantMessageStreaming,
  isStreamingMarkdownBlock,
  resolveMarkdownStreamingConfig,
} from "./markdownStreaming";

describe("resolveMarkdownStreamingConfig", () => {
  it("enables smooth pacing and word fade when reduce motion is off", () => {
    const config = resolveMarkdownStreamingConfig(false);

    expect(config).toEqual({
      smooth: true,
      animation: { type: "fade", duration: 180 },
      codeBlockMode: "progressive",
      tableMode: "progressive",
      mediaMode: "progressive",
    });
    expect(resolveMarkdownStreamingConfig(false)).toBe(config);
  });

  it("disables smooth pacing and fade animation when reduce motion is enabled", () => {
    const config = resolveMarkdownStreamingConfig(true);

    expect(config).toEqual({
      smooth: false,
      animation: "none",
      codeBlockMode: "progressive",
      tableMode: "progressive",
      mediaMode: "progressive",
    });
    expect(resolveMarkdownStreamingConfig(true)).toBe(config);
  });
});

describe("isStreamingMarkdownBlock", () => {
  it("marks only the last block as streaming", () => {
    expect(isStreamingMarkdownBlock(true, 0, 1)).toBe(true);
    expect(isStreamingMarkdownBlock(true, 0, 2)).toBe(false);
    expect(isStreamingMarkdownBlock(true, 1, 2)).toBe(true);
    expect(isStreamingMarkdownBlock(false, 0, 1)).toBe(false);
    expect(isStreamingMarkdownBlock(undefined, 0, 1)).toBe(false);
    expect(isStreamingMarkdownBlock(true, 0, 0)).toBe(false);
  });
});

describe("isAssistantMessageStreaming", () => {
  const runA = RunId.make("run-a");
  const runB = RunId.make("run-b");

  it("streams only while the message and its run are still active", () => {
    expect(isAssistantMessageStreaming({ streaming: true, runId: runA }, runA)).toBe(true);
    expect(isAssistantMessageStreaming({ streaming: true, runId: null }, null)).toBe(true);
    expect(isAssistantMessageStreaming({ streaming: true, runId: runA }, null)).toBe(false);
    expect(isAssistantMessageStreaming({ streaming: true, runId: runA }, runB)).toBe(false);
    expect(isAssistantMessageStreaming({ streaming: false, runId: runA }, runA)).toBe(false);
  });
});
