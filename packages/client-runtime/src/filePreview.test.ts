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
  it("cancels the unread body when the preview was already aborted", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
        throw new Error("Cleanup failed");
      },
    });
    const controller = new AbortController();
    controller.abort();
    await expect(readFilePreviewResponse(new Response(body), controller.signal)).rejects.toThrow(
      "Preview cancelled.",
    );
    expect(cancelled).toBe(true);
  });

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
