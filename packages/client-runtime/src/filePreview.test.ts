import {
  COMPOSER_CONTEXT_PREVIEW_COMMENT_MAX_CHARS,
  PreviewAnnotationContextRecord,
} from "@t3tools/contracts/composerContext";
import * as Schema from "effect/Schema";
import { regionAnnotation, regionBox, regionCommentRecord } from "./regionComment.ts";
import { describe, expect, it } from "vite-plus/test";
import { FILE_TEXT_PREVIEW_MAX_BYTES } from "@t3tools/shared/filePreview";
import {
  advanceSourceContentsRevision,
  decodeUndeclaredUtf8Html,
  externalFileMimeType,
  readFilePreviewResponse,
} from "./filePreview.ts";

describe("externalFileMimeType", () => {
  const docx = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

  it.each([
    ["report.docx", "text/plain; charset=utf-8", docx],
    ["report.docx", "application/octet-stream", docx],
    ["report.docx", "application/x-Custom", "application/x-Custom"],
    ["notes.txt", "text/plain", "text/plain"],
  ])("gives %s labeled %s the type %s", (name, mimeType, expected) => {
    expect(externalFileMimeType({ name, mimeType })).toBe(expected);
  });
});

describe("decodeUndeclaredUtf8Html", () => {
  const encode = (text: string) => new TextEncoder().encode(text);

  it.each([
    ["a comment", '<!-- legacy\n<meta charset="windows-1252">\n--><p>caffè</p>'],
    ["a description", '<meta name="description" content="Use charset=windows-1252"><p>caffè</p>'],
  ])("ignores a charset in %s", (_, html) => {
    expect(decodeUndeclaredUtf8Html(encode(html))).toBe(html);
  });

  it.each([
    ["after a comment", '<!-- legacy --><meta charset="windows-1252">'],
    ["after a title with comment syntax", '<title>What <!-- means</title><meta charset="big5">'],
    ["after a stray quote", '<html lang="en""><head><meta charset="big5">'],
    [
      "in a legacy Content-Type",
      '<meta http-equiv="content&#45;type" content="text/html; charset=big5">',
    ],
  ])("keeps a declaration %s", (_, html) => {
    expect(decodeUndeclaredUtf8Html(encode(html))).toBeNull();
  });
});

describe("readFilePreviewResponse", () => {
  it("supports native AbortSignal implementations without throwIfAborted", async () => {
    const signal = new AbortController().signal;
    Object.defineProperty(signal, "throwIfAborted", { value: undefined });
    await expect(readFilePreviewResponse(new Response("native text"), signal)).resolves.toEqual({
      text: "native text",
      truncated: false,
    });
  });

  it("stops consuming an unbounded response and cancels its stream", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(FILE_TEXT_PREVIEW_MAX_BYTES).fill(97));
      },
      cancel() {
        cancelled = true;
      },
    });
    const result = await readFilePreviewResponse(new Response(body), new AbortController().signal);
    expect(result.text.length).toBe(FILE_TEXT_PREVIEW_MAX_BYTES);
    expect(result.truncated).toBe(true);
    expect(cancelled).toBe(true);
  });

  it("rejects a file that ends before its known size", async () => {
    const signal = new AbortController().signal;
    await expect(readFilePreviewResponse(new Response("half"), signal, 8)).rejects.toThrow(
      "could not be loaded",
    );
  });
});

const isPreviewRecord = Schema.is(PreviewAnnotationContextRecord);

it("keeps the clipped region and file reference when a long comment reaches the composer limit", () => {
  const bounds = { width: 800, height: 600 };
  const rect = regionBox({ x: 900, y: 265 }, { x: 510, y: -20 }, bounds);
  const input = {
    id: "region-1",
    path: "design/overview.html",
    selection: { rect, bounds, surface: "viewport" as const, scroll: { x: 0, y: 400 } },
    comment: "x".repeat(COMPOSER_CONTEXT_PREVIEW_COMMENT_MAX_CHARS),
    createdAt: "2026-12-27T00:00:00Z",
  };
  const record = regionCommentRecord(input);
  expect(isPreviewRecord(record)).toBe(true);
  expect(record.pageUrl).toBe(input.path);
  expect(record.comment).toBe(regionAnnotation(input).comment);
  expect(record.comment).toMatch(
    /\[top-left \(510, 0\), size 290×265 in 800×600 viewport, scroll 0, 400\]$/,
  );
});

describe("advanceSourceContentsRevision", () => {
  it("advances revision on same-length edits and reverts, keeping reference on identical refreshes", () => {
    const initial = { contents: "const a = 1;", revision: 0 };
    const edited = advanceSourceContentsRevision(initial, "const b = 2;");
    const reverted = advanceSourceContentsRevision(edited, "const a = 1;");

    expect(edited.contents.length).toBe(initial.contents.length);
    expect(edited.revision).toBe(1);
    expect(reverted.revision).toBe(2);
    expect(advanceSourceContentsRevision(reverted, "const a = 1;")).toBe(reverted);
  });
});
