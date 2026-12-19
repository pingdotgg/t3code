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
    await expect(readFullFileTextResponse(new Response(body), bytes.length)).resolves.toBe(
      "# Título\n😀 body\n",
    );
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
    await expect(readFullFileTextResponse(new Response(body), 10)).resolves.toBeNull();
    expect(cancelled).toBe(true);
  });

  it("returns nothing for a partial or failed response", async () => {
    await expect(
      readFullFileTextResponse(new Response("part", { status: 206 })),
    ).resolves.toBeNull();
  });
});
