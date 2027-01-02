import { describe, expect, it } from "vite-plus/test";
import { FILE_TEXT_PREVIEW_MAX_BYTES } from "@t3tools/shared/filePreview";
import {
  advanceSourceContentsRevision,
  decodeUndeclaredUtf8Html,
  downloadWithRetry,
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
    await expect(
      readFilePreviewResponse(
        new Response("half", { headers: { "Content-Length": "4" } }),
        signal,
        8,
      ),
    ).rejects.toThrow("could not be loaded");
  });

  it("retries a 206 UTF-16LE download that ends cleanly before its Content-Range size", async () => {
    const text =
      "Header\n" + "Line with café data 0123456789\n".repeat(8500) + "FINAL DISTINCT LINE\n";
    const utf16 = new Uint8Array(2 + text.length * 2);
    utf16[0] = 0xff;
    utf16[1] = 0xfe;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      utf16[2 + i * 2] = code & 0xff;
      utf16[2 + i * 2 + 1] = code >> 8;
    }
    const fullSize = utf16.byteLength;
    const cutAt = fullSize - 200;
    const stream = (bytes: Uint8Array) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      });
    const signal = new AbortController().signal;
    const shortResponse = () =>
      new Response(stream(utf16.subarray(0, cutAt)), {
        status: 206,
        headers: { "Content-Range": `bytes 0-${fullSize - 1}/${fullSize}` },
      });

    await expect(readFilePreviewResponse(shortResponse(), signal, 0)).rejects.toThrow(
      "could not be loaded",
    );

    let attempts = 0;
    const result = await downloadWithRetry(
      () => {
        attempts++;
        return readFilePreviewResponse(
          attempts === 1
            ? shortResponse()
            : new Response(stream(utf16), {
                status: 206,
                headers: {
                  "Content-Range": `bytes 0-${fullSize - 1}/${fullSize}`,
                  "Content-Length": String(fullSize),
                },
              }),
          signal,
          0,
        );
      },
      { signal },
    );

    expect(attempts).toBe(2);
    expect(result.truncated).toBe(false);
    expect(result.text).toBe(text);
    expect(result.text).toContain("FINAL DISTINCT LINE");
  });

  it("checks Content-Length, ignores compressed header sizes, allows headerless streams, and keeps the 1 MiB cap", async () => {
    const signal = new AbortController().signal;
    await expect(
      readFilePreviewResponse(
        new Response("half", { status: 200, headers: { "Content-Length": "8" } }),
        signal,
        0,
      ),
    ).rejects.toThrow("could not be loaded");

    await expect(
      readFilePreviewResponse(
        new Response("short", {
          status: 200,
          headers: { "Content-Encoding": "gzip", "Content-Length": "999" },
        }),
        signal,
        0,
      ),
    ).resolves.toEqual({ text: "short", truncated: false });

    const localBody = new ReadableStream<Uint8Array<ArrayBuffer>>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("local"));
        controller.close();
      },
    });
    await expect(readFilePreviewResponse({ ok: true, body: localBody }, signal)).resolves.toEqual({
      text: "local",
      truncated: false,
    });

    const limit = FILE_TEXT_PREVIEW_MAX_BYTES + 1;
    const largeTotal = FILE_TEXT_PREVIEW_MAX_BYTES * 2;
    const cappedHeaders = {
      "Content-Range": `bytes 0-${limit - 1}/${largeTotal}`,
      "Content-Length": String(limit),
    };
    const cappedFull = await readFilePreviewResponse(
      new Response(new Uint8Array(limit).fill(97), { status: 206, headers: cappedHeaders }),
      signal,
      0,
    );
    expect(cappedFull.text.length).toBe(FILE_TEXT_PREVIEW_MAX_BYTES);
    expect(cappedFull.truncated).toBe(true);

    await expect(
      readFilePreviewResponse(
        new Response(new Uint8Array(FILE_TEXT_PREVIEW_MAX_BYTES).fill(97), {
          status: 206,
          headers: cappedHeaders,
        }),
        signal,
        0,
      ),
    ).rejects.toThrow("could not be loaded");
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
