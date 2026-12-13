import { NodeId, ThreadId, TurnItemId, type OrchestrationV2TurnItem } from "@t3tools/contracts";
import { TERMINAL_OUTPUT_TAIL_CHARS } from "@t3tools/shared/terminalOutput";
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

  it("does not store a WebP that a shell command printed as base64", () => {
    const webp = Buffer.concat([
      Buffer.from("RIFF\u0000\u0000\u0000\u0000WEBPVP8 ", "latin1"),
      Buffer.alloc(750 * 1024, 5),
    ]).toString("base64");
    const item: OrchestrationV2TurnItem = {
      ...itemBase,
      type: "command_execution",
      input: "base64 -w0 /tmp/test.webp",
      output: webp,
      exitCode: 0,
    };

    const stored = stripUnservedToolOutputImageBytes(item);

    const output = stored.type === "command_execution" ? (stored.output ?? "") : "";
    expect(output.startsWith("UklGR")).toBe(false);
    expect(output.length).toBeLessThanOrEqual(TERMINAL_OUTPUT_TAIL_CHARS);
  });

  describe("command output", () => {
    const command = (output: string): OrchestrationV2TurnItem => ({
      ...itemBase,
      type: "command_execution",
      input: "run",
      output,
      exitCode: 0,
    });
    const storedOutput = (output: string) => {
      const stored = stripUnservedToolOutputImageBytes(command(output));
      return stored.type === "command_execution" ? stored.output : undefined;
    };
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(30_000, 7),
    ]);
    const note = `[image/png base64 omitted, ${png.length} bytes]`;

    it("keeps every character around an image, however long the output is", () => {
      const before = `${"a".repeat(150_000)}\nhttps://github.com/acme/app/pull/7\n`;
      const after = `\nIMPORTANT ${"中".repeat(50_000)}`;

      expect(storedOutput(`${before}${png.toString("base64")}${after}`)).toBe(
        `${before}${note}${after}`,
      );
    });

    it("omits an image that base64 wrapped across lines", () => {
      const wrapped = png.toString("base64").replace(/.{76}/g, "$&\r\n");

      expect(storedOutput(`$ base64 a.png\n${wrapped}\ndone\n`)).toBe(
        `$ base64 a.png\n${note}\ndone\n`,
      );
    });

    it("keeps the line after a wrapped image whose last line is full width", () => {
      const exact = png.subarray(0, 57 * 400);
      const wrapped = exact.toString("base64").replace(/.{76}/g, "$&\n");
      const exactNote = `[image/png base64 omitted, ${exact.length} bytes]\n`;

      expect(storedOutput(`${wrapped}FAIL: validation rejected\n`)).toBe(
        `${exactNote}FAIL: validation rejected\n`,
      );
      expect(storedOutput(`${wrapped}done\n`)).toBe(`${exactNote}done\n`);
      expect(storedOutput(`${wrapped}done`)).toBe(`${exactNote}done`);
    });

    it("omits an image inside a data URL and keeps the JSON around it", () => {
      const json = (body: string) => `{"url":"data:image/png;base64,${body}","ok":true}`;

      expect(storedOutput(json(png.toString("base64")))).toBe(json(note));
    });

    it("returns the same item for long base64 that is not an image, and for a small image", () => {
      const text = command(`${Buffer.alloc(300_000, 65).toString("base64")}\n`);
      const icon = command(png.subarray(0, 2_000).toString("base64"));

      expect(stripUnservedToolOutputImageBytes(text)).toBe(text);
      expect(stripUnservedToolOutputImageBytes(icon)).toBe(icon);
    });
  });
});
