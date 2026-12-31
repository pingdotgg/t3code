import { describe, expect, it } from "vite-plus/test";
import { FILE_TEXT_PREVIEW_MAX_BYTES } from "@t3tools/shared/filePreview";
import { decodeUndeclaredUtf8Html, readFilePreviewResponse } from "./filePreview.ts";

describe("decodeUndeclaredUtf8Html", () => {
  it("ignores a charset declaration in an HTML comment", () => {
    const html = '<!doctype html><!-- legacy\n<meta charset="windows-1252">\n--><p>caffè</p>';
    expect(decodeUndeclaredUtf8Html(new TextEncoder().encode(html))).toBe(html);
  });

  it("keeps a charset declaration after an HTML comment", () => {
    const html = '<!-- legacy --><meta charset="windows-1252"><p>caffè</p>';
    expect(decodeUndeclaredUtf8Html(new TextEncoder().encode(html))).toBeNull();
  });

  it.each([
    ["a quoted attribute", '<x-preview.v2 data-example="<!--"></x-preview.v2>'],
    ["a stray quote", '<html lang="en""><head>'],
    ["a quote in an unquoted value", '<html lang=en"><head>'],
    ["a title", "<title>What <!-- means</title>"],
    ["a noscript fallback", "<noscript><!-- Enable JavaScript.</noscript>"],
  ])("keeps a declaration after %s", (_, prefix) => {
    const html = `${prefix}<meta charset = "iso-2022-jp"><p>\x1b$BF|K\\8l\x1b(B</p>`;
    expect(decodeUndeclaredUtf8Html(new TextEncoder().encode(html))).toBeNull();
  });

  it("ignores charset text in a description but honors a legacy Content-Type declaration", () => {
    const description = '<meta charset name="description"content="Headers > charset=windows-1252">';
    const html = `${description}<p>caffè</p>`;
    const declaration = '<meta content="text/html; charset=windows-1252"http-equiv="Content-Type">';
    const encode = (text: string) => new TextEncoder().encode(text);
    expect(decodeUndeclaredUtf8Html(encode(html))).toBe(html);
    expect(decodeUndeclaredUtf8Html(encode(`${declaration}${html}`))).toBeNull();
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
