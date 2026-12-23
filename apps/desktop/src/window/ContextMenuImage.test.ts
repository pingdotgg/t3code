import { beforeEach, expect, it, vi } from "vite-plus/test";
import type * as Electron from "electron";
import { copyContextMenuImage } from "./ContextMenuImage.ts";

const native = vi.hoisted(() => ({
  fetch: vi.fn(),
  createFromBuffer: vi.fn(),
  writeImage: vi.fn<(items: [{ blobs: { "image/png": Blob } }]) => Promise<void>>(),
  decodedImage: { isEmpty: vi.fn(() => false) },
  image: { isEmpty: vi.fn(() => false), toPNG: vi.fn(() => Buffer.from("png")) },
}));

vi.mock("electron", () => ({
  net: { fetch: native.fetch },
  nativeImage: { createFromBuffer: native.createFromBuffer },
  ClipboardItem: class {
    readonly blobs: Record<string, Blob>;
    constructor(blobs: Record<string, Blob>) {
      this.blobs = blobs;
    }
  },
  clipboard: { write: native.writeImage },
}));

const writtenPng = () => native.writeImage.mock.calls[0]?.[0][0].blobs["image/png"];
const mainFrame = { isDestroyed: vi.fn(() => false) };
const frame = { isDestroyed: vi.fn(() => false) };
const contents = {
  isDestroyed: vi.fn(() => false),
  copyImageAt: vi.fn(),
  executeJavaScriptInIsolatedWorld: vi.fn(),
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
  );

beforeEach(() => {
  vi.clearAllMocks();
  contents.isDestroyed.mockReturnValue(false);
  frame.isDestroyed.mockReturnValue(false);
  native.image.isEmpty.mockReturnValue(false);
  native.createFromBuffer.mockReturnValue(native.image);
  native.fetch.mockResolvedValue(new Response(Uint8Array.from(sourcePng)));
  native.writeImage.mockReset().mockResolvedValue(undefined);
  contents.executeJavaScriptInIsolatedWorld.mockRejectedValue(
    new Error("Image could not be decoded"),
  );
});

it("preserves the clipboard when the context-menu frame is missing", async () => {
  await copyContextMenuImage(
    contents as unknown as Electron.WebContents,
    { ...params, frame: null } as unknown as Electron.ContextMenuParams,
  );
  expect(contents.copyImageAt).not.toHaveBeenCalled();
  expect(native.fetch).not.toHaveBeenCalled();
  expect(native.writeImage).not.toHaveBeenCalled();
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
    expect(await writtenPng()?.text()).toBe("png");
  },
);

it.each([
  ["WebP", "UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAUAmJaQAA3AA/vz0AAA="],
  ["GIF", "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAkQBADs="],
])("copies %s using Chromium when nativeImage cannot decode it", async (_, base64) => {
  native.fetch.mockResolvedValue(new Response(Uint8Array.from(Buffer.from(base64, "base64"))));
  native.image.isEmpty.mockReturnValue(true);
  native.createFromBuffer.mockReturnValueOnce(native.image).mockReturnValue(native.decodedImage);
  contents.executeJavaScriptInIsolatedWorld.mockResolvedValue(Uint8Array.from(sourcePng).buffer);
  await copyImage();
  expect(native.createFromBuffer).toHaveBeenLastCalledWith(sourcePng);
  expect(await writtenPng()?.bytes()).toEqual(Uint8Array.from(sourcePng));
  expect(native.image.toPNG).not.toHaveBeenCalled();
});

it("preserves the clipboard if the source frame closes during Chromium decoding", async () => {
  native.image.isEmpty.mockReturnValue(true);
  native.createFromBuffer.mockReturnValueOnce(native.image).mockReturnValue(native.decodedImage);
  contents.executeJavaScriptInIsolatedWorld.mockImplementation(() => {
    frame.isDestroyed.mockReturnValue(true);
    return Promise.resolve(Uint8Array.from(sourcePng).buffer);
  });
  await copyImage();
  expect(native.writeImage).not.toHaveBeenCalled();
});

it("copies a GIF larger than the favicon pixel limit", async () => {
  const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAkQBADs=", "base64");
  gif.writeUInt16LE(2048, 6);
  gif.writeUInt16LE(1024, 8);
  native.fetch.mockResolvedValue(new Response(Uint8Array.from(gif)));
  native.image.isEmpty.mockReturnValue(true);
  native.createFromBuffer.mockReturnValueOnce(native.image).mockReturnValue(native.decodedImage);
  contents.executeJavaScriptInIsolatedWorld.mockResolvedValue(Uint8Array.from(sourcePng).buffer);
  await copyImage();
  expect(native.createFromBuffer).toHaveBeenLastCalledWith(sourcePng);
  expect(await writtenPng()?.bytes()).toEqual(Uint8Array.from(sourcePng));
});

it.each([
  "file:///private/image.png",
  "blob:https://example.com/image",
  "https://user:pass@example.com/image.png",
])("rejects unsupported or credential-bearing URLs: %s", async (srcURL) => {
  await expect(copyImage({ srcURL })).rejects.toThrow("Unsupported image URL");
  expect(native.fetch).not.toHaveBeenCalled();
  expect(native.writeImage).not.toHaveBeenCalled();
});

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

it("cancels oversized streams without a content-length", async () => {
  const cancel = vi.fn();
  native.fetch.mockResolvedValue(
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(32 * 1024 * 1024));
          controller.enqueue(new Uint8Array(1));
        },
        cancel,
      }),
    ),
  );
  await expect(copyImage()).rejects.toThrow("size limit");
  expect(cancel).toHaveBeenCalled();
  expect(native.writeImage).not.toHaveBeenCalled();
});

it("preserves the clipboard when the response is not an image", async () => {
  native.image.isEmpty.mockReturnValue(true);
  native.createFromBuffer.mockReturnValueOnce(native.image).mockReturnValue(native.decodedImage);
  await expect(copyImage()).rejects.toThrow("could not be decoded");
  expect(native.writeImage).not.toHaveBeenCalled();
});

it("rejects large decoded dimensions before image allocation", async () => {
  const oversizedPng = Buffer.from(sourcePng);
  oversizedPng.writeUInt32BE(4096, 16);
  oversizedPng.writeUInt32BE(4096, 20);
  native.fetch.mockResolvedValue(new Response(Uint8Array.from(oversizedPng)));
  await expect(copyImage()).rejects.toThrow("size limit");
  expect(native.createFromBuffer).not.toHaveBeenCalled();
  expect(native.image.toPNG).not.toHaveBeenCalled();
  expect(native.writeImage).not.toHaveBeenCalled();
});

it("preserves the clipboard when the encoded PNG exceeds the limit", async () => {
  native.image.toPNG.mockReturnValueOnce(Buffer.alloc(32 * 1024 * 1024 + 1));
  await expect(copyImage()).rejects.toThrow("size limit");
  expect(native.writeImage).not.toHaveBeenCalled();
});

it("does not copy after the source frame closes during the request", async () => {
  native.fetch.mockImplementation(() => {
    frame.isDestroyed.mockReturnValue(true);
    return Promise.resolve(new Response(Uint8Array.from(sourcePng)));
  });
  await copyImage();
  expect(native.writeImage).not.toHaveBeenCalled();
});

it("reports synchronous native clipboard failures", async () => {
  native.writeImage.mockImplementationOnce(() => {
    throw new Error("Clipboard unavailable");
  });
  await expect(copyImage()).rejects.toThrow("Clipboard unavailable");
});
