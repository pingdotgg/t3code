import { beforeEach, expect, it, vi } from "vite-plus/test";
import type * as Electron from "electron";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Reads back the file the module under test saved.
import * as NodeFSP from "node:fs/promises";
import * as NodeURL from "node:url";
import { copyContextMenuImage } from "./ContextMenuImage.ts";

const native = vi.hoisted(() => ({
  fetch: vi.fn(),
  createFromBuffer: vi.fn(),
  write: vi.fn(),
  clipboardHtml: "",
  image: { isEmpty: vi.fn(() => false), toPNG: vi.fn(() => Buffer.from("png")) },
}));

vi.mock("electron", () => ({
  nativeImage: { createFromBuffer: native.createFromBuffer },
  clipboard: {
    write: native.write,
    read: async () => [
      { types: ["text/html"], getType: async () => new Blob([native.clipboardHtml]) },
    ],
  },
  ClipboardItem: class {
    readonly blobs: Record<string, Blob>;
    constructor(blobs: Record<string, Blob>) {
      this.blobs = blobs;
    }
  },
}));

const mainFrame = { isDestroyed: vi.fn(() => false) };
const frame = { isDestroyed: vi.fn(() => false) };
const contents = {
  isDestroyed: vi.fn(() => false),
  copyImageAt: vi.fn(),
  executeJavaScriptInIsolatedWorld: vi.fn(),
  session: { fetch: native.fetch },
  mainFrame,
};
const params = {
  x: 12,
  y: 34,
  srcURL: "https://example.com/image.png",
  frame,
};
const sourcePng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAFklEQVR4nGP4TyFgGDVg1IBRA4aLAQBdePwur/3haQAAAABJRU5ErkJggg==",
  "base64",
);

const copyImage = (overrides: Partial<typeof params> = {}) =>
  copyContextMenuImage(
    contents as unknown as Electron.WebContents,
    { ...params, ...overrides } as unknown as Electron.ContextMenuParams,
    "linux",
  );

beforeEach(() => {
  vi.clearAllMocks();
  contents.isDestroyed.mockReturnValue(false);
  frame.isDestroyed.mockReturnValue(false);
  native.image.isEmpty.mockReturnValue(false);
  native.createFromBuffer.mockReturnValue(native.image);
  native.fetch.mockResolvedValue(new Response(Uint8Array.from(sourcePng)));
  native.write.mockResolvedValue(undefined);
  native.clipboardHtml = '<img src="https://example.com/image.png"/>';
  contents.executeJavaScriptInIsolatedWorld.mockRejectedValue(
    new Error("Image could not be decoded"),
  );
});

it.each(["https://example.com/image.png", `data:image/png;base64,${sourcePng.toString("base64")}`])(
  "copies an iframe image from %s",
  async (srcURL) => {
    await copyImage({ srcURL });
    if (srcURL.startsWith("https:")) {
      expect(native.fetch).toHaveBeenCalledWith(srcURL, {
        credentials: "omit",
        redirect: "error",
        signal: expect.any(AbortSignal),
      });
    } else {
      expect(native.fetch).not.toHaveBeenCalled();
    }
    expect(contents.copyImageAt).not.toHaveBeenCalled();
    expect(native.createFromBuffer).toHaveBeenCalledWith(sourcePng);
    const blob = native.write.mock.calls[0]?.[0][0].blobs["image/png"] as Blob;
    expect(blob.type).toBe("image/png");
    expect(Buffer.from(await blob.arrayBuffer())).toEqual(Buffer.from("png"));
  },
);

it.each([["WebP", "UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAUAmJaQAA3AA/vz0AAA="]])(
  "copies %s using Chromium when nativeImage cannot decode it",
  async (_, base64) => {
    native.fetch.mockResolvedValue(new Response(Uint8Array.from(Buffer.from(base64, "base64"))));
    native.image.isEmpty.mockReturnValue(true);
    contents.executeJavaScriptInIsolatedWorld.mockResolvedValue(Uint8Array.from(sourcePng).buffer);
    await copyImage();
    const blob = native.write.mock.calls[0]?.[0][0].blobs["image/png"] as Blob;
    expect(Buffer.from(await blob.arrayBuffer())).toEqual(sourcePng);
    expect(native.image.toPNG).not.toHaveBeenCalled();
  },
);

it.each(["file:///private/image.png", "https://user:pass@example.com/image.png"])(
  "rejects unsupported or credential-bearing URLs: %s",
  async (srcURL) => {
    await expect(copyImage({ srcURL })).rejects.toThrow("Unsupported image URL");
    expect(native.fetch).not.toHaveBeenCalled();
    expect(native.write).not.toHaveBeenCalled();
  },
);

it("cancels responses whose declared size exceeds the limit", async () => {
  const cancel = vi.fn();
  native.fetch.mockResolvedValue(
    new Response(new ReadableStream({ cancel }), {
      headers: { "content-length": String(32 * 1024 * 1024 + 1) },
    }),
  );
  await expect(copyImage()).rejects.toThrow("size limit");
  expect(cancel).toHaveBeenCalled();
  expect(native.createFromBuffer).not.toHaveBeenCalled();
});

it("rejects large decoded dimensions before image allocation", async () => {
  const oversizedPng = Buffer.from(sourcePng);
  oversizedPng.writeUInt32BE(4096, 16);
  oversizedPng.writeUInt32BE(4096, 20);
  native.fetch.mockResolvedValue(new Response(Uint8Array.from(oversizedPng)));
  await expect(copyImage()).rejects.toThrow("size limit");
  expect(native.createFromBuffer).not.toHaveBeenCalled();
  expect(native.image.toPNG).not.toHaveBeenCalled();
  expect(native.write).not.toHaveBeenCalled();
});

// A 640x360 animation of 40 frames: one frame is small, all frames together exceed the favicon budget.
const animatedGif = Buffer.concat([
  Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x80, 0x02, 0x68, 0x01, 0, 0, 0]),
  ...Array.from({ length: 40 }, () =>
    Buffer.from([0x2c, 0, 0, 0, 0, 0x80, 0x02, 0x68, 0x01, 0, 0x02, 0]),
  ),
  Buffer.from([0x3b]),
]);

const deferred = () => {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => (resolve = done));
  return { promise, resolve };
};

it("copies with Chromium at once, then adds the file of a main-frame GIF", async () => {
  const response = deferred();
  native.fetch.mockReturnValue(response.promise);
  native.image.isEmpty.mockReturnValue(true);
  contents.executeJavaScriptInIsolatedWorld.mockResolvedValue(Uint8Array.from(sourcePng).buffer);
  const copying = copyImage({ frame: mainFrame });
  expect(contents.copyImageAt).toHaveBeenCalledWith(12, 34);
  response.resolve(new Response(Uint8Array.from(animatedGif)));
  await copying;
  expect(native.write).toHaveBeenCalledTimes(1);
  const blobs = native.write.mock.calls[0]?.[0][0].blobs as Record<string, Blob>;
  expect(Buffer.from(await blobs["image/png"]!.arrayBuffer())).toEqual(sourcePng);
  const uriList = await blobs['electron application/osclipboard;format="text/uri-list"']!.text();
  expect(await NodeFSP.readFile(NodeURL.fileURLToPath(uriList.trim()))).toEqual(animatedGif);
});

it("keeps a newer clipboard copy made while a main-frame GIF was read", async () => {
  native.fetch.mockImplementation(async () => {
    native.clipboardHtml = "<p>copied text</p>";
    return new Response(Uint8Array.from(animatedGif));
  });
  native.image.isEmpty.mockReturnValue(true);
  contents.executeJavaScriptInIsolatedWorld.mockResolvedValue(Uint8Array.from(sourcePng).buffer);
  await copyImage({ frame: mainFrame });
  expect(contents.copyImageAt).toHaveBeenCalledWith(12, 34);
  expect(native.write).not.toHaveBeenCalled();
});

it("leaves a main-frame image that is not a GIF to Chromium", async () => {
  await copyImage({ frame: mainFrame });
  expect(native.fetch).toHaveBeenCalledWith(
    params.srcURL,
    expect.objectContaining({ credentials: "omit", redirect: "error" }),
  );
  expect(contents.copyImageAt).toHaveBeenCalledWith(12, 34);
  expect(native.createFromBuffer).not.toHaveBeenCalled();
  expect(native.write).not.toHaveBeenCalled();
});
