import { NodeId, ThreadId, TurnItemId, type OrchestrationV2TurnItem } from "@t3tools/contracts";
import {
  MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH,
  MAX_TOOL_OUTPUT_IMAGES,
  toolOutputImages,
} from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { stripUnservedToolOutputImageBytes } from "./toolOutputImageBytes.ts";

const PNG_BYTES = 3_000;
const PNG_BASE64 = Buffer.alloc(PNG_BYTES, 7).toString("base64");
const PADDED_BASE64 = Buffer.alloc(PNG_BYTES + 1, 9).toString("base64");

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

  it("strips ACP image shapes: Grok's native ImageContent and an MCP result behind an error", () => {
    const item = toolItem({
      rawOutput: { type: "ReadFile", ImageContent: { data: PNG_BASE64, mime_type: "image/png" } },
      failed: {
        error: "partial result",
        result: [{ type: "image", data: PADDED_BASE64, mimeType: "image/png" }],
      },
    });

    expect(outputOf(stripUnservedToolOutputImageBytes(item))).toEqual({
      rawOutput: {
        type: "ReadFile",
        ImageContent: { mime_type: "image/png", sizeBytes: PNG_BYTES },
      },
      failed: {
        error: "partial result",
        result: [{ type: "image", mimeType: "image/png", sizeBytes: PNG_BYTES + 1 }],
      },
    });
  });

  // regression: #16652 stop storing tool image bytes no client reads
  it("strips a Cursor image part that names no mime type", () => {
    const item = toolItem({
      content: [{ text: { text: "captured" } }, { image: { data: PNG_BASE64 } }],
    });

    expect(outputOf(stripUnservedToolOutputImageBytes(item))).toEqual({
      content: [{ text: { text: "captured" } }, { image: { sizeBytes: PNG_BYTES } }],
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

  it("keeps the image an MCP app receives in its tool result", () => {
    const panelImage = { type: "image", mimeType: "image/png", data: PNG_BASE64 };
    const item = toolItem(
      {
        t3McpApp: {
          attachmentId: "mcp-app-html",
          server: "grafana",
          tool: "get_panel_image",
          resourceUri: "ui://mcp-grafana/panel-viewer.html",
        },
        result: {
          content: [panelImage, { type: "text", text: "http://localhost:3000/d/abc?viewPanel=1" }],
          structuredContent: {
            deeplink: "http://localhost:3000/d/abc?viewPanel=1",
            thumbnail: `data:image/png;base64,${PNG_BASE64}`,
          },
        },
      },
      "mcp__grafana__get_panel_image",
    );

    const stripped = stripUnservedToolOutputImageBytes(item);

    expect(stripped).toBe(item);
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

  it.each([
    ["image", { type: "image", mime: "image/png" }],
    ["file", { type: "file", mime: "image/png", id: "prt_1" }],
  ])(
    "strips data-URL image bodies of an ACP Read %s attachment when viewedImagePath previews it",
    (_, attachment) => {
      const item = toolItem(
        {
          output: "Image read successfully",
          attachments: [{ ...attachment, url: `data:image/png;base64,${PNG_BASE64}` }],
        },
        "Read",
        "/repo/shot.png",
      );

      expect(JSON.stringify(outputOf(stripUnservedToolOutputImageBytes(item)))).not.toContain(
        PNG_BASE64,
      );
    },
  );

  it("strips an ACP or Pi Read image when viewedImagePath previews it", () => {
    const note = { type: "text", text: "Read image file [image/png]" };
    const item = toolItem(
      { content: [note, { type: "image", data: PNG_BASE64, mimeType: "image/png" }] },
      "read",
      " /repo/shot.PNG ",
    );

    expect(outputOf(stripUnservedToolOutputImageBytes(item))).toEqual({
      content: [note, { type: "image", mimeType: "image/png", sizeBytes: PNG_BYTES }],
    });
  });

  it.each([
    ["a non-image path", "/repo/notes.txt"],
    ["a line break", "/repo/sh\not.png"],
    ["a remote URL", "https://example.com/shot.png"],
    ["a home-relative path", "~/shot.png"],
    ["a protocol-relative URL", "//example.com/shot.png"],
    ["a data URI", "data:text/plain,shot.png"],
    ["a blob URI", "blob:https://example.com/shot.png"],
  ])("keeps served images when viewedImagePath is %s", (_, viewedImagePath) => {
    const item = toolItem(
      { content: [{ type: "image", data: PNG_BASE64, mimeType: "image/png" }] },
      "Read",
      viewedImagePath,
    );

    expect(stripUnservedToolOutputImageBytes(item)).toBe(item);
  });

  it("strips only the images past the last one an asset can serve", () => {
    const images = Array.from({ length: MAX_TOOL_OUTPUT_IMAGES + 2 }, () => ({
      type: "image",
      data: PNG_BASE64,
      mimeType: "image/png",
    }));

    const output = outputOf(stripUnservedToolOutputImageBytes(toolItem(images)));

    expect(Array.isArray(output) ? output.slice(0, MAX_TOOL_OUTPUT_IMAGES) : null).toEqual(
      images.slice(0, MAX_TOOL_OUTPUT_IMAGES),
    );
    expect(Array.isArray(output) ? output.slice(MAX_TOOL_OUTPUT_IMAGES) : null).toEqual([
      { type: "image", mimeType: "image/png", sizeBytes: PNG_BYTES },
      { type: "image", mimeType: "image/png", sizeBytes: PNG_BYTES },
    ]);
  });

  it("strips a served-position image larger than an asset may serve", () => {
    const oversized = "A".repeat(MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH + 4);
    const servable = { type: "image", data: PNG_BASE64, mimeType: "image/png" };
    const item = toolItem({
      content: [
        { type: "image", source: { type: "base64", media_type: "image/png", data: oversized } },
        servable,
      ],
    });

    const output = outputOf(stripUnservedToolOutputImageBytes(item)) as {
      content: ReadonlyArray<unknown>;
    };

    expect(output.content).toEqual([
      {
        type: "image",
        source: {
          type: "base64",
          media_type: "image/png",
          sizeBytes: ((MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH + 4) / 4) * 3,
        },
      },
      servable,
    ]);
    expect(output.content[1]).toBe(servable);
  });

  it("keeps image fields whose value is not a base64 body", () => {
    const item = toolItem({
      nested: {
        byId: { type: "image", data: "asset-id-42" },
        dataUrl: { type: "image", data: `data:image/png;base64,${PNG_BASE64}` },
        svg: {
          mimeType: "image/svg+xml",
          data: `<svg xmlns='http://www.w3.org/2000/svg'>${"<circle r='4'/>".repeat(8)}</svg>`,
        },
        remote: { type: "image", source: { type: "url", url: "https://example.test/shot.png" } },
        tiny: { type: "image", data: "AA==", mimeType: "image/png" },
        notImage: { mimeType: "application/pdf", data: PNG_BASE64 },
      },
    });

    expect(stripUnservedToolOutputImageBytes(item)).toBe(item);
  });

  // regression: #16652 stop storing tool image bytes no client reads
  it("measures the size instead of trusting one the provider supplied", () => {
    const item = toolItem({
      type: "image",
      file: { base64: PNG_BASE64, type: "image/png", sizeBytes: 0 },
    });

    expect(outputOf(stripUnservedToolOutputImageBytes(item))).toEqual({
      type: "image",
      file: { type: "image/png", sizeBytes: PNG_BYTES },
    });
  });

  it("does not mutate the provider's item and shares untouched siblings", () => {
    const untouched = { type: "text", text: "captured" };
    const output = {
      error: "partial result",
      result: [untouched, { type: "image", data: PNG_BASE64, mimeType: "image/png" }],
    };
    const item = toolItem(output);
    const snapshot = structuredClone(output);

    const stripped = outputOf(stripUnservedToolOutputImageBytes(item)) as typeof output;

    expect(outputOf(item)).toEqual(snapshot);
    expect(stripped.result[0]).toBe(untouched);
  });
});
