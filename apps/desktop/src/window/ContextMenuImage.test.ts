import { beforeEach, expect, it, vi } from "vite-plus/test";
import type * as Electron from "electron";
import { copyContextMenuImage } from "./ContextMenuImage.ts";

const native = vi.hoisted(() => ({
  fetch: vi.fn(),
  createFromBuffer: vi.fn(),
  write: vi.fn(),
  image: { isEmpty: vi.fn(() => false), toPNG: vi.fn(() => Buffer.from("png")) },
}));

vi.mock("electron", () => ({
  net: { fetch: native.fetch },
  nativeImage: { createFromBuffer: native.createFromBuffer },
  clipboard: { write: native.write },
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
  session: { fetch: native.fetch },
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

const sourceGif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
const writtenGif = async () => {
  const blob: Blob | undefined =
    native.write.mock.calls[0]?.[0][0].blobs[
      'electron application/osclipboard;format="com.compuserve.gif"'
    ];
  return blob ? Buffer.from(await blob.arrayBuffer()) : null;
};

const copyImage = (overrides: Partial<typeof params> = {}) =>
  copyContextMenuImage(
    contents as unknown as Electron.WebContents,
    { ...params, ...overrides } as unknown as Electron.ContextMenuParams,
    "darwin",
  );

beforeEach(() => {
  vi.clearAllMocks();
  contents.isDestroyed.mockReturnValue(false);
  frame.isDestroyed.mockReturnValue(false);
  native.image.isEmpty.mockReturnValue(false);
  native.createFromBuffer.mockReturnValue(native.image);
  native.fetch.mockResolvedValue(new Response(Uint8Array.from(sourcePng)));
  native.write.mockResolvedValue(undefined);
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

it.each([
  ["an iframe", frame],
  ["the app's own page", mainFrame],
])("keeps a GIF from %s animated by writing its bytes beside the PNG", async (_, target) => {
  native.fetch.mockResolvedValue(new Response(Uint8Array.from(sourceGif)));
  await copyImage({ srcURL: "https://example.com/image.gif", frame: target });
  expect(native.write).toHaveBeenCalledOnce();
  expect(await writtenGif()).toEqual(sourceGif);
  expect(native.write.mock.calls[0]?.[0][0].blobs["image/png"]).toBeInstanceOf(Blob);
  // Chromium's copy lands after it is asked for and would replace the GIF with a still.
  expect(contents.copyImageAt).not.toHaveBeenCalled();
});

it("leaves other images in the app's own page to Chromium", async () => {
  await copyImage({ frame: mainFrame });
  expect(contents.copyImageAt).toHaveBeenCalledWith(12, 34);
  expect(native.write).not.toHaveBeenCalled();

  native.fetch.mockRejectedValue(new Error("offline"));
  await copyImage({ frame: mainFrame, srcURL: "blob:https://example.com/id" });
  expect(contents.copyImageAt).toHaveBeenCalledTimes(2);
});

it("does not let Chromium replace a copy made while the image was being read", async () => {
  let respond = (_: Response) => {};
  native.fetch.mockReturnValueOnce(new Promise<Response>((resolve) => (respond = resolve)));
  const first = copyImage({ frame: mainFrame });
  await copyImage();
  respond(new Response(Uint8Array.from(sourcePng)));
  await first;
  expect(contents.copyImageAt).not.toHaveBeenCalled();
  expect(native.write).toHaveBeenCalledOnce();
});
