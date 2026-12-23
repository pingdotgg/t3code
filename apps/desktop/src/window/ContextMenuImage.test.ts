// oxlint-disable effecttsgo/node-builtin-import -- reads the temporary file a GIF copy leaves for other apps.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodeURL from "node:url";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import type * as Electron from "electron";
import { copyContextMenuImage, copyGifToClipboard } from "./ContextMenuImage.ts";

const native = vi.hoisted(() => ({
  fetch: vi.fn(),
  createFromBuffer: vi.fn(),
  write: vi.fn(),
  read: vi.fn(),
  image: { isEmpty: vi.fn(() => false), toPNG: vi.fn(() => Buffer.from("png")) },
}));

vi.mock("electron", () => ({
  app: { getPath: () => NodeOS.tmpdir() },
  net: { fetch: native.fetch },
  nativeImage: { createFromBuffer: native.createFromBuffer },
  clipboard: { write: native.write, read: native.read },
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

const sourceGif = Buffer.from(
  "R0lGODlhAgACAPAAAP8AAAAA/yH/C05FVFNDQVBFMi4wAwEAAAAh+QQACgAAACwAAAAAAgACAAACAoRRACH5BAAKAAAALAAAAAACAAIAAAIChFEAOw==",
  "base64",
);
const rawFormat = (name: string) => `electron application/osclipboard;format="${name}"`;

const copyImage = (overrides: Partial<typeof params> = {}, platform: NodeJS.Platform = "darwin") =>
  copyContextMenuImage(
    contents as unknown as Electron.WebContents,
    { ...params, ...overrides } as unknown as Electron.ContextMenuParams,
    platform,
  );
const writtenBlobs = (call = 0) =>
  native.write.mock.calls[call]?.[0][0].blobs as Record<string, Blob>;
const blobBytes = async (blob: Blob | undefined) => Buffer.from(await blob!.arrayBuffer());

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
  ["darwin", "com.compuserve.gif", "public.file-url", rawFormat("public.png")],
  ["win32", "image/gif", "#15", "image/png"],
  ["linux", "image/gif", "text/uri-list", "image/png"],
] as const)(
  "copies a GIF on %s as its own bytes, a file other apps can paste, and a still",
  async (platform, gifFormat, fileFormat, pngFormat) => {
    await copyGifToClipboard({
      gif: sourceGif,
      png: sourcePng,
      platform,
      fileName: "../party parrot.gif",
    });

    const blobs = writtenBlobs();
    expect(await blobBytes(blobs[rawFormat(gifFormat)])).toEqual(sourceGif);
    expect(await blobBytes(blobs[pngFormat])).toEqual(sourcePng);
    const reference = await blobBytes(blobs[rawFormat(fileFormat)]);
    const path =
      platform === "win32"
        ? reference.subarray(20, -4).toString("utf16le")
        : NodeURL.fileURLToPath(reference.toString().trim());
    expect(path).toMatch(/party-parrot\.gif$/);
    expect(NodeFS.readFileSync(path)).toEqual(sourceGif);

    // The next GIF copy replaces the file the clipboard pointed at.
    await copyGifToClipboard({ gif: sourceGif, png: sourcePng, platform, fileName: "next.gif" });
    await vi.waitFor(() => expect(NodeFS.existsSync(path)).toBe(false));
  },
);

const stillOnClipboard = (srcURL: string) => ({
  types: ["text/html", "image/png"],
  getType: async () => new Blob([`<img src="${srcURL}">`]),
});

it("copies a main-frame image at once, then replaces a GIF's still once it has landed", async () => {
  const srcURL = "https://example.com/party.gif?a=1&b=2";
  contents.executeJavaScriptInIsolatedWorld
    .mockResolvedValueOnce(Uint8Array.from(sourceGif).buffer)
    .mockResolvedValueOnce(Uint8Array.from(sourcePng).buffer);
  // Chromium encodes the still after copyImageAt returns; until then the old contents remain.
  native.read
    .mockResolvedValueOnce([{ types: ["text/plain"] }])
    .mockResolvedValue([stillOnClipboard(srcURL.replaceAll("&", "&amp;"))]);

  const copied = copyImage({ frame: mainFrame, srcURL });
  expect(contents.copyImageAt).toHaveBeenCalledWith(12, 34);
  await copied;

  expect(native.read).toHaveBeenCalledTimes(2);
  expect(native.write).toHaveBeenCalledTimes(1);
  expect(await blobBytes(writtenBlobs()[rawFormat("com.compuserve.gif")])).toEqual(sourceGif);
  expect(native.fetch).not.toHaveBeenCalled();
});

it("leaves a main-frame image that is not a GIF to Chromium's own copy", async () => {
  contents.executeJavaScriptInIsolatedWorld.mockResolvedValueOnce(null);
  await copyImage({ frame: mainFrame });
  expect(contents.copyImageAt).toHaveBeenCalledWith(12, 34);
  expect(native.write).not.toHaveBeenCalled();
});

it("reads a main-frame GIF the page may not fetch as the app", async () => {
  const srcURL = "https://example.com/party.gif";
  contents.executeJavaScriptInIsolatedWorld
    .mockRejectedValueOnce(new TypeError("Failed to fetch"))
    .mockResolvedValueOnce(Uint8Array.from(sourcePng).buffer);
  native.fetch.mockResolvedValueOnce(new Response(Uint8Array.from(sourceGif)));
  native.read.mockResolvedValue([stillOnClipboard(srcURL)]);
  await copyImage({ frame: mainFrame, srcURL });
  expect(await blobBytes(writtenBlobs()[rawFormat("com.compuserve.gif")])).toEqual(sourceGif);
});

it("copies an iframe GIF with its animation", async () => {
  native.fetch.mockResolvedValue(new Response(Uint8Array.from(sourceGif)));
  contents.executeJavaScriptInIsolatedWorld.mockResolvedValue(Uint8Array.from(sourcePng).buffer);
  await copyImage({ srcURL: "https://example.com/a/party.gif?size=2" }, "linux");
  expect(await blobBytes(writtenBlobs()[rawFormat("image/gif")])).toEqual(sourceGif);
  expect((await blobBytes(writtenBlobs()[rawFormat("text/uri-list")])).toString()).toMatch(
    /\/party\.gif\r\n$/,
  );
});
