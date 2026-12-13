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
    const body = Buffer.concat([Buffer.from("WEBPVP8 ", "latin1"), Buffer.alloc(750 * 1024, 5)]);
    // RIFF states the size of what follows it; the strip ends the image there.
    const riff = Buffer.from("RIFF\u0000\u0000\u0000\u0000", "latin1");
    riff.writeUInt32LE(body.length, 4);
    const webp = Buffer.concat([riff, body]).toString("base64");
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
    const pngChunk = (type: string, length: number) => {
      const chunk = Buffer.alloc(12 + length, 7);
      chunk.writeUInt32BE(length, 0);
      chunk.write(type, 4, "latin1");
      return chunk;
    };
    const pngOf = (byteLength: number) =>
      Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        pngChunk("IHDR", 13),
        pngChunk("IDAT", 8_192),
        pngChunk("IDAT", byteLength - 8_261),
        pngChunk("IEND", 0),
      ]);
    const webpOf = (byteLength: number) => {
      const webp = Buffer.alloc(byteLength, 5);
      webp.write("RIFF", 0, "latin1");
      webp.writeUInt32LE(byteLength - 8, 4);
      webp.write("WEBPVP8 ", 8, "latin1");
      return webp;
    };
    const noteOf = (image: Buffer, type: string) =>
      `[image/${type} base64 omitted, ${image.length} bytes]`;
    const wrap = (image: Buffer, lineBreak: string) =>
      image.toString("base64").replace(/.{76}/g, `$&${lineBreak}`);
    const png = pngOf(30_000);
    const note = noteOf(png, "png");

    it("keeps every character around an image, however long the output is", () => {
      const before = `${"a".repeat(150_000)}\nhttps://github.com/acme/app/pull/7\n`;
      const after = `\nIMPORTANT ${"中".repeat(50_000)}`;

      expect(storedOutput(`${before}${png.toString("base64")}${after}`)).toBe(
        `${before}${note}${after}`,
      );
    });

    // 30,000 and 57 * 400 bytes encode without padding, 30,001 and 30,002 with it.
    it.each([
      ["webp", webpOf(30_000)],
      ["webp", webpOf(30_001)],
      ["webp", webpOf(30_002)],
      ["png", pngOf(30_000)],
      ["png", pngOf(30_001)],
      ["png", pngOf(57 * 400)],
    ])("keeps text printed right after an unwrapped %s", (type, image) => {
      const encoded = image.toString("base64");

      expect(storedOutput(`${encoded}FAIL: validation rejected\n`)).toBe(
        `${noteOf(image, type)}FAIL: validation rejected\n`,
      );
      expect(storedOutput(`${encoded}PASS`)).toBe(`${noteOf(image, type)}PASS`);
    });

    it.each([
      ["webp", webpOf(57 * 400), "\n"],
      ["webp", webpOf(30_000), "\n"],
      ["webp", webpOf(30_001), "\r\n"],
      ["png", pngOf(57 * 400), "\r\n"],
      ["png", pngOf(30_000), "\n"],
      ["png", pngOf(30_002), "\n"],
    ])("keeps the lines after a wrapped %s", (type, image, lineBreak) => {
      const wrapped = wrap(image, lineBreak).trimEnd();
      const imageNote = noteOf(image, type);

      for (const next of ["FAIL: validation rejected", "KEY=", "PASS", "done"]) {
        expect(storedOutput(`$ base64 a\n${wrapped}\n${next}\n`)).toBe(
          `$ base64 a\n${imageNote}\n${next}\n`,
        );
        expect(storedOutput(`${wrapped}${next}`)).toBe(`${imageNote}${next}`);
      }
    });

    it("omits an image inside a data URL and keeps the JSON around it", () => {
      const json = (body: string) => `{"url":"data:image/png;base64,${body}","ok":true}`;

      expect(storedOutput(json(png.toString("base64")))).toBe(json(note));
    });

    it("returns the same item when the output does not hold a whole large image", () => {
      const cut = png.toString("base64").slice(0, -8);
      for (const output of [
        `${Buffer.alloc(300_000, 65).toString("base64")}\n`,
        webpOf(2_000).toString("base64"),
        cut,
        `${wrap(png, "\n").slice(0, 20_000)}\nKilled\n`,
        webpOf(30_000).fill(5, 4, 8).toString("base64"),
      ]) {
        const item = command(output);
        expect(stripUnservedToolOutputImageBytes(item)).toBe(item);
      }
    });
  });
});
