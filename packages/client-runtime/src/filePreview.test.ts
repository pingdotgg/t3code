import { describe, expect, it } from "vite-plus/test";
import { FILE_TEXT_PREVIEW_MAX_BYTES } from "@t3tools/shared/filePreview";
import { readFilePreviewResponse, readFullFileTextResponse } from "./filePreview.ts";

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

describe("readFullFileTextResponse", () => {
  it("reads a body without Content-Length, joining characters split across chunks", async () => {
    const bytes = new TextEncoder().encode("# Título\n😀 body\n");
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    });
    const size = { sizeBytes: bytes.length, maxBytes: bytes.length };
    await expect(readFullFileTextResponse(new Response(body), size)).resolves.toBe(
      "# Título\n😀 body\n",
    );
    // A dropped connection ends the body early without an error.
    await expect(
      readFullFileTextResponse(new Response(bytes.slice(0, 10)), size),
    ).resolves.toBeNull();
  });

  it("returns nothing and cancels the download once the body passes the cap", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(6).fill(97));
      },
      cancel() {
        cancelled = true;
      },
    });
    await expect(
      readFullFileTextResponse(new Response(body), { sizeBytes: 6, maxBytes: 10 }),
    ).resolves.toBeNull();
    expect(cancelled).toBe(true);
  });
});
