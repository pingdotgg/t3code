import { NodeId, ThreadId, TurnItemId, type OrchestrationV2TurnItem } from "@t3tools/contracts";
import { toolOutputImages } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { stripUnservedToolOutputImageBytes } from "./toolOutputImageBytes.ts";

const PNG_BYTES = 3_000;
const PNG_BASE64 = Buffer.alloc(PNG_BYTES, 7).toString("base64");
const PADDED_BASE64 = Buffer.alloc(PNG_BYTES + 1, 9).toString("base64");

const SCREENSHOT_APP = {
  attachmentId: "thread-tool-html",
  server: "claude.ai Shopify",
  tool: "theme_screenshot",
  resourceUri: "ui://widget/theme-screenshot",
} as const;

const now = DateTime.makeUnsafe("2026-10-06T00:00:00.000Z");

const itemBase = {
  id: TurnItemId.make("turn-item:tool"),
  threadId: ThreadId.make("thread:tool"),
  runId: null,
  nodeId: NodeId.make("node:tool"),
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "completed",
  title: null,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
} as const;

function toolItem(
  output: unknown,
  toolName = "Read",
  viewedImagePath?: string,
): OrchestrationV2TurnItem {
  return {
    ...itemBase,
    type: "dynamic_tool",
    toolName,
    input: { file_path: "/tmp/shot.png" },
    output,
    ...(viewedImagePath === undefined ? {} : { viewedImagePath }),
  };
}

function outputOf(item: OrchestrationV2TurnItem): unknown {
  return item.type === "dynamic_tool" ? item.output : undefined;
}

describe("stripUnservedToolOutputImageBytes", () => {
  it("replaces the base64 of Claude's structured Read result with its measured size", () => {
    const item = toolItem({
      type: "image",
      file: {
        base64: PNG_BASE64,
        type: "image/png",
        originalSize: PNG_BYTES,
        dimensions: { originalWidth: 180, originalHeight: 180 },
      },
    });

    expect(outputOf(stripUnservedToolOutputImageBytes(item))).toEqual({
      type: "image",
      file: {
        type: "image/png",
        originalSize: PNG_BYTES,
        dimensions: { originalWidth: 180, originalHeight: 180 },
        sizeBytes: PNG_BYTES,
      },
    });
  });

  it("keeps the screenshots a tool-output-image asset serves", () => {
    const claudeImage = {
      type: "image",
      source: { type: "base64", media_type: "image/png", data: PNG_BASE64 },
    };
    const mcpImage = { type: "image", data: PADDED_BASE64, mimeType: "image/jpeg" };
    const item = toolItem(
      { content: [{ type: "text", text: "captured" }, claudeImage, mcpImage] },
      "mcp__t3-code__device_screenshot",
    );

    const stripped = stripUnservedToolOutputImageBytes(item);

    expect(stripped).toBe(item);
    expect(toolOutputImages(outputOf(stripped))).toEqual([
      { mimeType: "image/png", data: PNG_BASE64 },
      { mimeType: "image/jpeg", data: PADDED_BASE64 },
    ]);
  });

  it("keeps the screenshot an MCP app is sent from its stored result", () => {
    const item = toolItem(
      {
        t3McpApp: SCREENSHOT_APP,
        result: {
          content: [
            { type: "image", data: PNG_BASE64, mimeType: "image/webp" },
            { type: "text", text: '{"path":"/"}' },
          ],
          structuredContent: { path: "/" },
        },
      },
      "mcp__claude_ai_Shopify__theme_screenshot",
    );

    expect(stripUnservedToolOutputImageBytes(item)).toBe(item);
  });

  it("strips image bodies beside a forged app reference", () => {
    const item = toolItem(
      {
        t3McpApp: { server: "acme" },
        result: { content: [{ type: "image", data: PNG_BASE64, mimeType: "image/png" }] },
      },
      "mcp__acme__shot",
    );

    expect(outputOf(stripUnservedToolOutputImageBytes(item))).toEqual({
      t3McpApp: { server: "acme" },
      result: { content: [{ type: "image", mimeType: "image/png", sizeBytes: PNG_BYTES }] },
    });
  });

  it("strips image bodies beside an app reference another tool reported", () => {
    const item = toolItem({
      t3McpApp: SCREENSHOT_APP,
      result: { content: [{ type: "image", data: PNG_BASE64, mimeType: "image/png" }] },
    });

    expect(outputOf(stripUnservedToolOutputImageBytes(item))).toEqual({
      t3McpApp: SCREENSHOT_APP,
      result: { content: [{ type: "image", mimeType: "image/png", sizeBytes: PNG_BYTES }] },
    });
  });

  it("strips an MCP app's screenshot when its result is too large to send", () => {
    const largeBytes = 300_000;
    const item = toolItem(
      {
        t3McpApp: SCREENSHOT_APP,
        result: {
          content: [
            {
              type: "image",
              data: Buffer.alloc(largeBytes, 7).toString("base64"),
              mimeType: "image/webp",
            },
          ],
        },
      },
      "mcp__claude_ai_Shopify__theme_screenshot",
    );

    expect(outputOf(stripUnservedToolOutputImageBytes(item))).toEqual({
      t3McpApp: SCREENSHOT_APP,
      result: { content: [{ type: "image", mimeType: "image/webp", sizeBytes: largeBytes }] },
    });
  });

  it("strips every image body when viewedImagePath previews Claude's Read result", () => {
    const item = toolItem(
      {
        content: [
          { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_BASE64 } },
        ],
        structuredContent: {
          type: "image",
          file: { base64: PADDED_BASE64, type: "image/png", originalSize: PNG_BYTES + 1 },
        },
      },
      "Read",
      "/repo/shot.png",
    );

    expect(outputOf(stripUnservedToolOutputImageBytes(item))).toEqual({
      content: [
        {
          type: "image",
          source: { type: "base64", media_type: "image/png", sizeBytes: PNG_BYTES },
        },
      ],
      structuredContent: {
        type: "image",
        file: { type: "image/png", originalSize: PNG_BYTES + 1, sizeBytes: PNG_BYTES + 1 },
      },
    });
  });

  it.each([["a non-image path", "/repo/notes.txt"]])(
    "keeps served images when viewedImagePath is %s",
    (_, viewedImagePath) => {
      const item = toolItem(
        { content: [{ type: "image", data: PNG_BASE64, mimeType: "image/png" }] },
        "Read",
        viewedImagePath,
      );

      expect(stripUnservedToolOutputImageBytes(item)).toBe(item);
    },
  );

  it("keeps image fields whose value is not a base64 body", () => {
    const item = toolItem({
      nested: {
        byId: { type: "image", data: "asset-id-42" },
        svg: {
          mimeType: "image/svg+xml",
          data: `<svg xmlns='http://www.w3.org/2000/svg'>${"<circle r='4'/>".repeat(8)}</svg>`,
        },
        dataUrl: { type: "image", data: `data:image/png;base64,${PNG_BASE64}` },
        remote: { type: "image", source: { type: "url", url: "https://example.test/shot.png" } },
        tiny: { type: "image", data: "AA==", mimeType: "image/png" },
        notImage: { mimeType: "application/pdf", data: PNG_BASE64 },
      },
    });

    expect(stripUnservedToolOutputImageBytes(item)).toBe(item);
  });
});
