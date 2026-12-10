import { NodeId, ThreadId, TurnItemId, type OrchestrationV2TurnItem } from "@t3tools/contracts";
import { MCP_APP_OUTPUT_KEY } from "@t3tools/shared/mcpApp";
import { toolOutputImages } from "@t3tools/shared/toolOutput";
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

  it("strips uppercase inline image data URIs and unambiguous image-only base64 keys without sibling mime metadata", () => {
    const largeBase64 = Buffer.alloc(20_000, 5).toString("base64");
    const upperDataUri = `prefix DATA:IMAGE/PNG;BASE64,${largeBase64} suffix`;
    const commandItem: OrchestrationV2TurnItem = {
      ...itemBase,
      type: "command_execution",
      input: "cat image.txt",
      output: upperDataUri,
    };
    const strippedCommand = stripUnservedToolOutputImageBytes(commandItem);
    expect(strippedCommand.type).toBe("command_execution");
    if (strippedCommand.type === "command_execution") {
      expect(strippedCommand.output).toBe("prefix [omitted inline image/png image (20 KB)] suffix");
    }

    const toolWithImageKeys = toolItem({
      openai: { b64_json: PNG_BASE64 },
      snake: { image_base64: PNG_BASE64 },
      camel: { imageBase64: PADDED_BASE64 },
      rawData: { imageData: PNG_BASE64 },
      keepShort: { b64_json: "AA==" },
      keepText: { imageData: "not base64 content!" },
      inlineUpper: upperDataUri,
    });
    expect(outputOf(stripUnservedToolOutputImageBytes(toolWithImageKeys))).toEqual({
      openai: { sizeBytes: PNG_BYTES },
      snake: { sizeBytes: PNG_BYTES },
      camel: { sizeBytes: PNG_BYTES + 1 },
      rawData: { sizeBytes: PNG_BYTES },
      keepShort: { b64_json: "AA==" },
      keepText: { imageData: "not base64 content!" },
      inlineUpper: "prefix [omitted inline image/png image (20 KB)] suffix",
    });
  });

  it("keeps MCP app output.result and input image payloads within the 256 KiB budget and strips oversized or invalid envelopes", () => {
    const app = {
      attachmentId: "att-1",
      server: "docs",
      tool: "chart",
      resourceUri: "ui://docs/chart",
    };
    const largeDataUri = `data:image/png;base64,${Buffer.alloc(20_000, 4).toString("base64")}`;
    const withinBudget = {
      ...itemBase,
      type: "dynamic_tool" as const,
      toolName: "docs.chart",
      input: { imageBase64: PNG_BASE64, preview: largeDataUri },
      output: {
        [MCP_APP_OUTPUT_KEY]: app,
        result: {
          content: [{ type: "image", mimeType: "image/png", data: PNG_BASE64 }],
          structuredContent: {
            b64_json: PNG_BASE64,
            image_base64: PNG_BASE64,
            imageBase64: PADDED_BASE64,
            imageData: PNG_BASE64,
            inline: largeDataUri,
          },
        },
      },
    } satisfies OrchestrationV2TurnItem;
    expect(stripUnservedToolOutputImageBytes(withinBudget)).toBe(withinBudget);

    const oversizedBytes = 220_000;
    const oversizedBase64 = Buffer.alloc(oversizedBytes, 6).toString("base64");
    const oversizedResult = {
      ...withinBudget,
      input: { imageBase64: PNG_BASE64 },
      output: {
        [MCP_APP_OUTPUT_KEY]: app,
        result: { structuredContent: { imageData: oversizedBase64 } },
      },
    } satisfies OrchestrationV2TurnItem;
    const strippedOversizedResult = stripUnservedToolOutputImageBytes(oversizedResult);
    expect(strippedOversizedResult.type).toBe("dynamic_tool");
    if (strippedOversizedResult.type === "dynamic_tool") {
      expect(strippedOversizedResult.input).toEqual({ imageBase64: PNG_BASE64 });
      expect(strippedOversizedResult.output).toEqual({
        [MCP_APP_OUTPUT_KEY]: app,
        result: { structuredContent: { sizeBytes: oversizedBytes } },
      });
    }

    const oversizedInput = {
      ...withinBudget,
      input: { imageBase64: oversizedBase64 },
      output: {
        [MCP_APP_OUTPUT_KEY]: app,
        result: { structuredContent: { imageData: PNG_BASE64 } },
      },
    } satisfies OrchestrationV2TurnItem;
    const strippedOversizedInput = stripUnservedToolOutputImageBytes(oversizedInput);
    expect(strippedOversizedInput.type).toBe("dynamic_tool");
    if (strippedOversizedInput.type === "dynamic_tool") {
      expect(strippedOversizedInput.input).toEqual({ sizeBytes: oversizedBytes });
      expect(strippedOversizedInput.output).toBe(oversizedInput.output);
    }

    const forgedApp = {
      ...withinBudget,
      input: { imageBase64: PNG_BASE64 },
      output: {
        [MCP_APP_OUTPUT_KEY]: { ...app, resourceUri: "https://example.test/chart" },
        result: { structuredContent: { imageData: PNG_BASE64 } },
      },
    } satisfies OrchestrationV2TurnItem;
    const strippedForged = stripUnservedToolOutputImageBytes(forgedApp);
    expect(strippedForged.type).toBe("dynamic_tool");
    if (strippedForged.type === "dynamic_tool") {
      expect(strippedForged.input).toEqual({ sizeBytes: PNG_BYTES });
      expect(strippedForged.output).toEqual({
        [MCP_APP_OUTPUT_KEY]: { ...app, resourceUri: "https://example.test/chart" },
        result: { structuredContent: { sizeBytes: PNG_BYTES } },
      });
    }
  });
});
