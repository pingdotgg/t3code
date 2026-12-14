// oxlint-disable effecttsgo/node-builtin-import -- reads the real file the clipboard is pointed at.
import { beforeEach, expect, it, vi } from "vite-plus/test";
import type * as Electron from "electron";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { writeClipboardImage } from "./ClipboardImage.ts";
import { prepareContextMenuImageCopy } from "./ContextMenuImage.ts";

const native = vi.hoisted(() => ({
  fetch: vi.fn(),
  createFromBuffer: vi.fn(),
  write: vi.fn(),
  image: { isEmpty: vi.fn(() => false), toPNG: vi.fn(() => Buffer.from("png")) },
}));

vi.mock("electron", () => ({
  app: { getPath: () => NodeOS.tmpdir() },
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
const written = () => native.write.mock.calls.at(-1)?.[0][0].blobs as Record<string, Blob>;
const writtenGif = async () =>
  Buffer.from(
    await written()['electron application/osclipboard;format="com.compuserve.gif"']!.arrayBuffer(),
  );
const writtenGifFile = async () => NodeURL.fileURLToPath(await written()["text/uri-list"]!.text());

const prepare = (overrides: Partial<typeof params> = {}) =>
  prepareContextMenuImageCopy(
    contents as unknown as Electron.WebContents,
    { ...params, ...overrides } as unknown as Electron.ContextMenuParams,
    "darwin",
  );
const copyImage = async (overrides: Partial<typeof params> = {}) => {
  const image = prepare(overrides);
  await image.ready;
  await image.copy();
};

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
  ["a top frame", mainFrame],
])("keeps a GIF from %s animated: its bytes and a file beside the PNG", async (_, target) => {
  native.fetch.mockResolvedValue(new Response(Uint8Array.from(sourceGif)));
  contents.executeJavaScriptInIsolatedWorld.mockResolvedValue(Uint8Array.from(sourcePng).buffer);
  await copyImage({ srcURL: "https://example.com/image.gif", frame: target });
  expect(native.write).toHaveBeenCalledOnce();
  expect(await writtenGif()).toEqual(sourceGif);
  // Chromium apps paste a GIF only from a file.
  expect(NodeFS.readFileSync(await writtenGifFile())).toEqual(sourceGif);
  expect(Buffer.from(await written()["image/png"]!.arrayBuffer())).toEqual(sourcePng);
  // Chromium's copy lands after it is asked for and would replace the GIF with a still.
  expect(contents.copyImageAt).not.toHaveBeenCalled();
  // nativeImage may decode every frame.
  expect(native.createFromBuffer).not.toHaveBeenCalled();
});

it("copies a GIF whose frames together exceed the still image's pixel budget", async () => {
  const frames = 50;
  const header = Buffer.from("GIF89a\0\0\0\0\0\0\0", "latin1");
  header.writeUInt16LE(480, 6);
  header.writeUInt16LE(360, 8);
  const descriptor = Buffer.from([0x2c, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 1, 0, 0]);
  descriptor.writeUInt16LE(480, 5);
  descriptor.writeUInt16LE(360, 7);
  const animation = Buffer.concat([
    header,
    ...Array.from({ length: frames }, () => descriptor),
    Buffer.from([0x3b]),
  ]);
  expect(480 * 360 * frames).toBeGreaterThan((32 * 1024 * 1024) / 4);
  native.fetch.mockResolvedValue(new Response(Uint8Array.from(animation)));
  contents.executeJavaScriptInIsolatedWorld.mockResolvedValue(Uint8Array.from(sourcePng).buffer);
  await copyImage({ frame: mainFrame });
  expect(await writtenGif()).toEqual(animation);
  expect(contents.copyImageAt).not.toHaveBeenCalled();
});

it("copies any other top-frame image through Chromium at the click, without waiting", async () => {
  native.fetch.mockReturnValue(new Promise(() => {}));
  await prepare({ frame: mainFrame }).copy();
  expect(contents.copyImageAt).toHaveBeenCalledWith(12, 34);

  native.fetch.mockResolvedValue(new Response(Uint8Array.from(sourcePng)));
  await copyImage({ frame: mainFrame });
  await copyImage({ frame: mainFrame, srcURL: "blob:https://example.com/id" });
  expect(contents.copyImageAt).toHaveBeenCalledTimes(3);
  expect(native.write).not.toHaveBeenCalled();
});

it("leaves the clipboard alone when a newer copy was made while the GIF file was saved", async () => {
  let current = true;
  const stale = writeClipboardImage("darwin", sourcePng, sourceGif, () => current);
  current = false;
  await stale;
  expect(native.write).not.toHaveBeenCalled();
});

it("removes the previous GIF file once another image replaces it on the clipboard", async () => {
  await writeClipboardImage("darwin", sourcePng, sourceGif);
  const file = await writtenGifFile();
  await writeClipboardImage("darwin", sourcePng);
  expect(NodeFS.existsSync(NodePath.dirname(file))).toBe(false);
});
