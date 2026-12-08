import { expect, it, vi } from "vite-plus/test";

import { readMediaBlob, readMediaPng } from "./mediaContent";

const PNG_BYTES = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

it("copies a data URL image without fetching it", async () => {
  // The desktop renderer's connect-src rejects data: URLs the way fetch rejects a CORS failure.
  using fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));
  const src = `data:image/png;base64,${btoa(String.fromCharCode(...PNG_BYTES))}`;

  const png = await readMediaPng(src);

  expect(fetch).not.toHaveBeenCalled();
  expect(png.type).toBe("image/png");
  expect([...new Uint8Array(await png.arrayBuffer())]).toEqual(PNG_BYTES);
});

it("reads media the renderer cannot fetch through the desktop main process", async () => {
  using fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));
  const readMedia = vi.fn().mockResolvedValue({
    status: 200,
    mimeType: "image/png",
    data: new Uint8Array(PNG_BYTES),
  });
  vi.stubGlobal("window", { desktopBridge: { readMedia } });
  try {
    const png = await readMediaPng("https://example.com/image.png");

    expect(fetch).toHaveBeenCalledOnce();
    expect(readMedia).toHaveBeenCalledWith("https://example.com/image.png");
    expect([...new Uint8Array(await png.arrayBuffer())]).toEqual(PNG_BYTES);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("reports streamed download progress and stops on cancel without the desktop fallback", async () => {
  const body = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
          controller.enqueue(new Uint8Array([4, 5]));
          controller.close();
        },
      }),
      { headers: { "content-length": "5", "content-type": "application/zip" } },
    );
  using fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => body());
  const readMedia = vi.fn();
  vi.stubGlobal("window", { desktopBridge: { readMedia } });
  try {
    const onProgress = vi.fn();
    const blob = await readMediaBlob("https://example.com/a.zip", { onProgress });

    expect(onProgress.mock.calls).toEqual([[{ loaded: 3, total: 5 }], [{ loaded: 5, total: 5 }]]);
    expect(blob.type).toBe("application/zip");
    expect([...new Uint8Array(await blob.arrayBuffer())]).toEqual([1, 2, 3, 4, 5]);

    fetch.mockRejectedValue(new DOMException("Aborted", "AbortError"));
    const cancel = new AbortController();
    cancel.abort();
    await expect(
      readMediaBlob("https://example.com/a.zip", { signal: cancel.signal, onProgress }),
    ).rejects.toThrow();
    expect(readMedia).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});
