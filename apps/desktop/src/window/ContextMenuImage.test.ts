// oxlint-disable-next-line effecttsgo/node-builtin-import -- Inspects and cleans up temporary GIF files written for clipboard file references.
import * as NodeFSP from "node:fs/promises";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Resolves filenames and directories of temporary GIF files in assertions.
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type * as Electron from "electron";
import { copyContextMenuImage, copyPngToClipboard, copySourceGif } from "./ContextMenuImage.ts";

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
const animatedGif = Buffer.from(
  "R0lGODlhAgACAIAAAP8AAAAA/yH/C05FVFNDQVBFMi4wAwEAAAAh+QQECgAAACwAAAAAAgACAAACAwQIFAAh+QQECgAAACwAAAAAAgACAAACA0yYFAA7",
  "base64",
);
const rawFormat = (name: string) => `electron application/osclipboard;format="${name}"`;
const writtenBlobs = (callIndex = 0) =>
  native.write.mock.calls[callIndex]?.[0][0].blobs as Record<string, Blob>;
const blobBytes = async (blob: Blob | undefined) =>
  Buffer.from(new Uint8Array((await blob?.arrayBuffer()) ?? new ArrayBuffer(0)));

const tempDirsToCleanup = new Set<string>();

function trackTempFilePath(filePath: string): string {
  tempDirsToCleanup.add(NodePath.dirname(filePath));
  return filePath;
}

const copyImage = (overrides: Partial<typeof params> = {}, platform: NodeJS.Platform = "linux") =>
  copyContextMenuImage(
    contents as unknown as Electron.WebContents,
    { ...params, ...overrides } as unknown as Electron.ContextMenuParams,
    platform,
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

afterEach(async () => {
  for (const dir of tempDirsToCleanup) {
    await NodeFSP.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
  tempDirsToCleanup.clear();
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
    const blob = writtenBlobs()["image/png"];
    expect(blob?.type).toBe("image/png");
    expect(await blobBytes(blob)).toEqual(Buffer.from("png"));
  },
);

it.each([["WebP", "UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAUAmJaQAA3AA/vz0AAA="]])(
  "copies %s using Chromium when nativeImage cannot decode it",
  async (_, base64) => {
    native.fetch.mockResolvedValue(new Response(Uint8Array.from(Buffer.from(base64, "base64"))));
    native.image.isEmpty.mockReturnValue(true);
    contents.executeJavaScriptInIsolatedWorld.mockResolvedValue(Uint8Array.from(sourcePng).buffer);
    await copyImage();
    expect(await blobBytes(writtenBlobs()["image/png"])).toEqual(sourcePng);
    expect(native.image.toPNG).not.toHaveBeenCalled();
  },
);

it.each(["darwin", "linux", "win32"] as const)(
  "writes raw GIF bytes, a temporary .gif file reference, and a PNG fallback on %s",
  async (platform) => {
    await copySourceGif({
      gif: animatedGif,
      png: sourcePng,
      platform,
      fileName: "../../party parrot.GIF",
    });

    const blobs = writtenBlobs();
    let tempFilePath: string;
    if (platform === "darwin") {
      expect(Object.keys(blobs)).toEqual([
        rawFormat("com.compuserve.gif"),
        rawFormat("public.file-url"),
        rawFormat("public.png"),
      ]);
      expect(await blobBytes(blobs[rawFormat("com.compuserve.gif")])).toEqual(animatedGif);
      expect(await blobBytes(blobs[rawFormat("public.png")])).toEqual(sourcePng);
      const fileUrl = (await blobBytes(blobs[rawFormat("public.file-url")])).toString("utf8");
      tempFilePath = trackTempFilePath(NodeURL.fileURLToPath(fileUrl));
    } else if (platform === "win32") {
      expect(Object.keys(blobs)).toEqual([rawFormat("#15"), rawFormat("image/gif"), "image/png"]);
      expect(await blobBytes(blobs[rawFormat("image/gif")])).toEqual(animatedGif);
      expect(await blobBytes(blobs["image/png"])).toEqual(sourcePng);
      const hdrop = await blobBytes(blobs[rawFormat("#15")]);
      expect([hdrop.readUInt32LE(0), hdrop.readUInt32LE(16)]).toEqual([20, 1]);
      expect(hdrop.subarray(hdrop.byteLength - 4)).toEqual(Buffer.from([0, 0, 0, 0]));
      tempFilePath = trackTempFilePath(
        hdrop.subarray(20, hdrop.byteLength - 4).toString("utf16le"),
      );
    } else {
      expect(Object.keys(blobs)).toEqual([
        rawFormat("image/gif"),
        rawFormat("text/uri-list"),
        rawFormat("image/png"),
      ]);
      expect(await blobBytes(blobs[rawFormat("image/gif")])).toEqual(animatedGif);
      expect(await blobBytes(blobs[rawFormat("image/png")])).toEqual(sourcePng);
      const uriList = (await blobBytes(blobs[rawFormat("text/uri-list")])).toString("utf8");
      expect(uriList.endsWith("\r\n")).toBe(true);
      tempFilePath = trackTempFilePath(NodeURL.fileURLToPath(uriList.trim()));
    }

    expect(NodePath.basename(tempFilePath)).toBe("party-parrot.gif");
    expect(await NodeFSP.readFile(tempFilePath)).toEqual(animatedGif);
  },
);

it("removes the previous temporary GIF directory once a newer GIF copy succeeds", async () => {
  await copySourceGif({
    gif: animatedGif,
    png: sourcePng,
    platform: "darwin",
    fileName: "one.gif",
  });
  const firstUrl = (await blobBytes(writtenBlobs(0)[rawFormat("public.file-url")])).toString(
    "utf8",
  );
  const firstDir = NodePath.dirname(trackTempFilePath(NodeURL.fileURLToPath(firstUrl)));

  await copySourceGif({
    gif: animatedGif,
    png: sourcePng,
    platform: "darwin",
    fileName: "two.gif",
  });
  const secondUrl = (await blobBytes(writtenBlobs(1)[rawFormat("public.file-url")])).toString(
    "utf8",
  );
  const secondPath = trackTempFilePath(NodeURL.fileURLToPath(secondUrl));

  await vi.waitFor(async () => {
    await expect(NodeFSP.access(firstDir)).rejects.toThrow();
  });
  expect(await NodeFSP.readFile(secondPath)).toEqual(animatedGif);
});

it.each([
  ["main-frame", mainFrame],
  ["iframe", frame],
] as const)(
  "preserves animated GIF bytes on %s context-menu Copy Image",
  async (_, targetFrame) => {
    native.fetch.mockResolvedValue(new Response(Uint8Array.from(animatedGif)));
    contents.executeJavaScriptInIsolatedWorld.mockResolvedValue(Uint8Array.from(sourcePng).buffer);

    await copyImage({ frame: targetFrame, srcURL: "https://example.com/party.gif" }, "darwin");

    if (targetFrame === mainFrame) {
      expect(contents.copyImageAt).toHaveBeenCalledWith(12, 34);
    } else {
      expect(contents.copyImageAt).not.toHaveBeenCalled();
    }
    const blobs = writtenBlobs();
    expect(await blobBytes(blobs[rawFormat("com.compuserve.gif")])).toEqual(animatedGif);
    expect(await blobBytes(blobs[rawFormat("public.png")])).toEqual(sourcePng);
    const fileUrl = (await blobBytes(blobs[rawFormat("public.file-url")])).toString("utf8");
    const tempPath = trackTempFilePath(NodeURL.fileURLToPath(fileUrl));
    expect(NodePath.basename(tempPath)).toBe("party.gif");
  },
);

it("serializes overlapping clipboard writes so an older GIF copy never commits last", async () => {
  const firstWrite = Promise.withResolvers<void>();
  const started: string[] = [];
  native.write.mockImplementationOnce(async () => {
    started.push("gif");
    await firstWrite.promise;
  });
  native.write.mockImplementationOnce(async () => {
    started.push("png");
  });

  const first = copySourceGif({ gif: animatedGif, png: sourcePng, platform: "darwin" });
  await vi.waitFor(() => expect(started).toEqual(["gif"]));

  const second = copyPngToClipboard(sourcePng);
  await Promise.resolve();
  expect(started).toEqual(["gif"]);

  firstWrite.resolve();
  await Promise.all([first, second]);

  expect(started).toEqual(["gif", "png"]);
  const gifUrl = (await blobBytes(writtenBlobs(0)[rawFormat("public.file-url")])).toString("utf8");
  trackTempFilePath(NodeURL.fileURLToPath(gifUrl));
});

it("copies the rendered main-frame image immediately without waiting for the GIF probe", async () => {
  const pendingFetch = Promise.withResolvers<Response>();
  native.fetch.mockReturnValue(pendingFetch.promise);

  const copy = copyImage({ frame: mainFrame, srcURL: "https://example.com/photo.png" }, "darwin");
  await vi.waitFor(() => expect(contents.copyImageAt).toHaveBeenCalledWith(12, 34));

  const cancel = vi.fn();
  let pulled = 0;
  pendingFetch.resolve(
    new Response(
      new ReadableStream({
        pull(controller) {
          pulled += 1;
          controller.enqueue(Uint8Array.from(sourcePng));
        },
        cancel,
      }),
    ),
  );
  await copy;

  expect(cancel).toHaveBeenCalledOnce();
  expect(pulled).toBeLessThanOrEqual(2);
  expect(native.write).not.toHaveBeenCalled();
});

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
