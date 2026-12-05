import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("expo/fetch", () => ({ fetch: vi.fn() }));
vi.mock("../../state/assets", () => ({ useAssetUrlState: vi.fn() }));

import { readFullFileTextResponse } from "./useFullFileText";

function streamResponse(
  chunks: ReadonlyArray<Uint8Array>,
  options: { status?: number; contentLength?: string | null } = {},
) {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  const headers = new Headers();
  if (options.contentLength !== undefined && options.contentLength !== null) {
    headers.set("content-length", options.contentLength);
  }
  return { status: options.status ?? 200, headers, body };
}

describe("readFullFileTextResponse", () => {
  const enc = new TextEncoder();

  it("reads chunked 200 UTF-8 responses without Content-Length up to the byte cap", async () => {
    const controller = new AbortController();
    const response = streamResponse([enc.encode("# Title\n"), enc.encode("body\n")]);
    await expect(readFullFileTextResponse(response, controller.signal, 64)).resolves.toBe(
      "# Title\nbody\n",
    );
  });

  it("aborts and returns null on oversized streams, partial 206 responses, NUL bytes, or invalid UTF-8", async () => {
    const onAbort = vi.fn();
    const signal = new AbortController().signal;

    await expect(
      readFullFileTextResponse(
        streamResponse([enc.encode("123456"), enc.encode("78901")]),
        signal,
        10,
        onAbort,
      ),
    ).resolves.toBeNull();
    expect(onAbort).toHaveBeenCalledTimes(1);

    await expect(
      readFullFileTextResponse(streamResponse([enc.encode("part")], { status: 206 }), signal, 64),
    ).resolves.toBeNull();

    await expect(
      readFullFileTextResponse(streamResponse([new Uint8Array([65, 0, 66])]), signal, 64),
    ).resolves.toBeNull();

    await expect(
      readFullFileTextResponse(streamResponse([new Uint8Array([0xff, 0xfe])]), signal, 64),
    ).resolves.toBeNull();
  });
});
