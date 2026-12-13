import { NodeId, ThreadId, TurnItemId, type OrchestrationV2TurnItem } from "@t3tools/contracts";
import { toolOutputImages } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { stripUnservedToolOutputImageBytes } from "./toolOutputImageBytes.ts";
import { projectTurnItemForWire } from "./WireProjection.ts";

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
  it("does not store a raw WebP base64 dump printed to command stdout", () => {
    const webpBase64 = Buffer.concat([
      Buffer.from("RIFF\u0000\u0000\u0000\u0000WEBPVP8 ", "latin1"),
      Buffer.alloc(768 * 1024, 7),
    ]).toString("base64");
    const item: OrchestrationV2TurnItem = {
      ...itemBase,
      type: "command_execution",
      input: "base64 -w0 /tmp/frame.webp",
      output: webpBase64,
    };

    const stored = stripUnservedToolOutputImageBytes(item);
    const output = stored.type === "command_execution" ? (stored.output ?? "") : "";

    expect(webpBase64.startsWith("UklGR")).toBe(true);
    expect(output).not.toContain(webpBase64);
    expect(Buffer.byteLength(output, "utf8")).toBeLessThanOrEqual(256 * 1024);
  });

  it("keeps both ends of long command output and its failure classification", () => {
    const webpBase64 = Buffer.concat([
      Buffer.from("RIFF\u0000\u0000\u0000\u0000WEBPVP8 ", "latin1"),
      Buffer.alloc(768 * 1024, 7),
    ]).toString("base64");
    const output = `cat: missing: No such file or directory\nframe=${webpBase64}\nPASS\n`;
    const item: OrchestrationV2TurnItem = {
      ...itemBase,
      type: "command_execution",
      input: 'cat missing; echo "frame=$(base64 -w0 /tmp/f.webp)"; echo PASS',
      output,
    };

    const stored = stripUnservedToolOutputImageBytes(item);
    if (stored.type !== "command_execution") throw new Error("expected a command");

    expect(Buffer.byteLength(stored.output!, "utf8")).toBeLessThanOrEqual(256 * 1024);
    expect(stored.output).toMatch(/^cat: missing: No such file or directory\nframe=UklGR/);
    expect(stored.output).toMatch(/\nPASS\n$/);
    expect(stripUnservedToolOutputImageBytes(stored)).toBe(stored);
    expect(projectTurnItemForWire(stored)).toMatchObject({ outputIndicatesFailure: true });
  });

  it("stores command output within the detail budget unchanged", () => {
    const item: OrchestrationV2TurnItem = {
      ...itemBase,
      type: "command_execution",
      input: "build",
      output: `BUILD_ID=42\n${"x".repeat(72_000)}`,
    };

    expect(stripUnservedToolOutputImageBytes(item)).toBe(item);
  });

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
