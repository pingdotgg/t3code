import { expect, it, vi } from "vite-plus/test";

import { readMediaPng, remoteMediaHost } from "./mediaContent";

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

it.each([
  ["https://example.com/a.png", "example.com"],
  ["//cdn.example.com:8443/a.png", "cdn.example.com:8443"],
  ["HTTP://Example.com/x", "example.com"],
  ["http://localhost:5173/a.png", "localhost:5173"],
  ["data:image/png;base64,AA==", null],
  ["blob:https://example.com/0f3a", null],
  ["./shot.png", null],
  ["https://", null],
  ["", null],
  ["ftp://example.com/a.png", null],
])("names the host a remote media source would contact: %s", (src, host) => {
  expect(remoteMediaHost(src)).toBe(host);
});
