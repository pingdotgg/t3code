import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("expo/fetch", () => ({ fetch: vi.fn() }));
vi.mock("../../state/assets", () => ({ useAssetUrlState: vi.fn() }));

import { readFullFileTextResponse } from "./useFullFileText";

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
