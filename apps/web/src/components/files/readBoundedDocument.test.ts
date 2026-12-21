import { expect, it, vi } from "vite-plus/test";

import { readBoundedDocument } from "./readBoundedDocument";

const brokenBody = (beforeError?: () => void) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3]));
    },
    pull(controller) {
      beforeError?.();
      controller.error(new TypeError("network error"));
    },
  });

it.each([1024, Infinity])(
  "reports a body that breaks mid-stream as unavailable unless aborted (limit %s)",
  async (limit) => {
    const read = (body: ReadableStream<Uint8Array>, signal: AbortSignal) => {
      vi.stubGlobal("fetch", async () => new Response(body));
      return readBoundedDocument("/doc.pdf", signal, limit);
    };
    try {
      await expect(read(brokenBody(), new AbortController().signal)).rejects.toMatchObject({
        code: "document-unavailable",
      });
      const controller = new AbortController();
      const reason = new DOMException("closed", "AbortError");
      await expect(
        read(
          brokenBody(() => controller.abort(reason)),
          controller.signal,
        ),
      ).rejects.toBe(reason);
    } finally {
      vi.unstubAllGlobals();
    }
  },
);
