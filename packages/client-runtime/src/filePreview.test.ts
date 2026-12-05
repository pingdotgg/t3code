import { describe, expect, it, vi } from "vite-plus/test";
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

function streamResponse(chunks: ReadonlyArray<Uint8Array>) {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  return { status: 200, headers: new Headers(), body };
}

describe("readFullFileTextResponse", () => {
  const enc = new TextEncoder();

  it("reads chunked 200 UTF-8 responses without Content-Length up to the byte cap", async () => {
    const response = streamResponse([enc.encode("# Title\n"), enc.encode("body\n")]);
    await expect(
      readFullFileTextResponse(response, new AbortController().signal, 64),
    ).resolves.toBe("# Title\nbody\n");
  });

  it("stops reading and aborts the request once a stream passes the byte cap", async () => {
    const onAbort = vi.fn();
    const response = streamResponse([enc.encode("123456"), enc.encode("78901")]);
    await expect(
      readFullFileTextResponse(response, new AbortController().signal, 10, onAbort),
    ).resolves.toBeNull();
    expect(onAbort).toHaveBeenCalledTimes(1);
  });
});
