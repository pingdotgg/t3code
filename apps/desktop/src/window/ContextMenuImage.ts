// oxlint-disable-next-line effecttsgo/node-builtin-import -- Runs in promise code outside the Effect runtime; a clipboard file reference needs a real file.
import * as NodeFSP from "node:fs/promises";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Joins the temporary directory and the file name.
import * as NodePath from "node:path";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Promise code outside the Effect runtime waits for Chromium's own clipboard write.
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeURL from "node:url";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import * as Electron from "electron";
import { sourceDimensions } from "../preview/FaviconCapture.ts";
import decodeImageScript from "./decodeContextMenuImage.js?raw";
import readGifScript from "./readContextMenuGif.js?raw";

const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
// The clipboard is shared, so only the most recent Copy Image may write to it.
let latestCopy = 0;
let clipboardWrites: Promise<void> = Promise.resolve();
let gifFileDir: string | null = null;

// A write commits when its blobs are read, so two in flight can land in either order.
function writeLatest(copy: number, write: () => Promise<void>): Promise<void> {
  const run = clipboardWrites.then(() => (copy === latestCopy ? write() : undefined));
  clipboardWrites = run.catch(() => undefined);
  return run;
}

const rawFormat = (name: string) => `electron application/osclipboard;format="${name}"`;
const isGif = (bytes: Uint8Array) => imageMimeTypeFromBytes(bytes) === "image/gif";
const removeDir = (dir: string) =>
  void NodeFSP.rm(dir, { recursive: true, force: true }).catch(() => undefined);

function gifFileName(name: string | undefined): string {
  const stem = (name ?? "")
    .replace(/^.*[\\/]/, "")
    .replace(/\.[^.]*$/, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 64);
  // Windows refuses device names whatever the extension.
  return `${stem === "" || /^(?:con|prn|aux|nul|com\d|lpt\d)$/i.test(stem) ? "image" : stem}.gif`;
}

async function writeGifFile(gif: Buffer, name: string | undefined) {
  const dir = await NodeFSP.mkdtemp(
    NodePath.join(Electron.app.getPath("temp"), "t3code-copied-gif-"),
  ).catch(() => null);
  if (dir === null) return null;
  const path = NodePath.join(dir, gifFileName(name));
  try {
    await NodeFSP.writeFile(path, gif, { mode: 0o600 });
    return { dir, path };
  } catch {
    removeDir(dir);
    return null;
  }
}

// Win32 CF_HDROP: a 20-byte DROPFILES header (offset to the list, wide characters), then the path.
function dropFiles(path: string): Buffer {
  const list = Buffer.from(`${path}\0\0`, "utf16le");
  const buffer = Buffer.alloc(20 + list.byteLength);
  buffer.writeUInt32LE(20, 0);
  buffer.writeUInt32LE(1, 16);
  list.copy(buffer, 20);
  return buffer;
}

/**
 * Chromium apps (Slack, Discord, T3 Code) only paste an animated GIF from a file reference, native
 * apps read the GIF type, and everything else takes the still PNG.
 */
function gifClipboardItem(input: {
  readonly gif: Buffer;
  readonly png: Uint8Array;
  readonly platform: NodeJS.Platform;
  readonly path: string | null;
}): Electron.ClipboardItem {
  const gif = new Blob([Uint8Array.from(input.gif)], { type: "image/gif" });
  const png = new Blob([Uint8Array.from(input.png)], { type: "image/png" });
  const url = input.path === null ? null : NodeURL.pathToFileURL(input.path).href;
  if (input.platform === "darwin") {
    return new Electron.ClipboardItem({
      [rawFormat("com.compuserve.gif")]: gif,
      ...(url === null ? {} : { [rawFormat("public.file-url")]: new Blob([url]) }),
      [rawFormat("public.png")]: png,
    });
  }
  if (input.platform === "win32") {
    return new Electron.ClipboardItem({
      // "#15" is the CF_HDROP format number; Windows has no name for it.
      ...(input.path === null
        ? {}
        : { [rawFormat("#15")]: new Blob([Uint8Array.from(dropFiles(input.path))]) }),
      [rawFormat("image/gif")]: gif,
      "image/png": png,
    });
  }
  return new Electron.ClipboardItem({
    [rawFormat("image/gif")]: gif,
    ...(url === null ? {} : { [rawFormat("text/uri-list")]: new Blob([`${url}\r\n`]) }),
    "image/png": png,
  });
}

interface GifCopy {
  readonly gif: Buffer;
  readonly png: Uint8Array;
  readonly platform: NodeJS.Platform;
  readonly fileName: string | undefined;
}

function writeGif(copy: number, input: GifCopy): Promise<void> {
  return writeLatest(copy, async () => {
    const file = await writeGifFile(input.gif, input.fileName);
    try {
      await Electron.clipboard.write([gifClipboardItem({ ...input, path: file?.path ?? null })]);
    } catch (cause) {
      if (file) removeDir(file.dir);
      throw cause;
    }
    // The clipboard no longer points at the previous copy's file.
    if (gifFileDir !== null) removeDir(gifFileDir);
    gifFileDir = file?.dir ?? null;
  });
}

function writePng(copy: number, png: Uint8Array): Promise<void> {
  return writeLatest(copy, () =>
    Electron.clipboard.write([
      new Electron.ClipboardItem({
        "image/png": new Blob([Uint8Array.from(png)], { type: "image/png" }),
      }),
    ]),
  );
}

export function copyPngToClipboard(png: Uint8Array): Promise<void> {
  return writePng(++latestCopy, png);
}

/** Copies a GIF with its animation, beside a still PNG for targets that cannot take one. */
export function copyGifToClipboard(input: GifCopy): Promise<void> {
  const copy = ++latestCopy;
  return isGif(input.gif) && input.gif.byteLength <= MAX_IMAGE_BYTES
    ? writeGif(copy, input)
    : writePng(copy, input.png);
}

function fileNameFromUrl(srcURL: string): string | undefined {
  if (!/^https?:/i.test(srcURL)) return undefined;
  const name = new URL(srcURL).pathname.split("/").at(-1) ?? "";
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

/** Reads an image as the app, without the page's cookies; null when `gifOnly` meets another type. */
async function readSourceImage(srcURL: string, gifOnly = false): Promise<Buffer | null> {
  const url = new URL(srcURL);
  if (
    !["https:", "http:", "data:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    (url.protocol === "data:" && srcURL.length > MAX_IMAGE_BYTES * 3)
  ) {
    throw new Error("Unsupported image URL");
  }
  const fetchImage = url.protocol === "data:" ? globalThis.fetch : Electron.net.fetch;
  const response = await fetchImage(url.href, {
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok || Number(response.headers.get("content-length")) > MAX_IMAGE_BYTES) {
    await response.body?.cancel();
    throw new Error("Image request failed or exceeded the size limit");
  }
  if (!response.body) throw new Error("Image response has no body");

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  let sniffed = !gifOnly;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      byteLength += chunk.value.byteLength;
      if (byteLength > MAX_IMAGE_BYTES) {
        await reader.cancel();
        throw new Error("Image exceeded the size limit");
      }
      chunks.push(chunk.value);
      if (!sniffed && byteLength >= 6) {
        sniffed = true;
        if (!isGif(Buffer.concat(chunks, byteLength))) {
          await reader.cancel();
          return null;
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
  return sniffed ? Buffer.concat(chunks, byteLength) : null;
}

/** The GIF a main-frame image shows, or null when it shows anything else. */
async function readMainFrameGif(
  contents: Electron.WebContents,
  srcURL: string,
): Promise<Buffer | null> {
  try {
    // The page reaches its own blob: URLs and HTTP cache, which the app cannot.
    const bytes: unknown = await contents.executeJavaScriptInIsolatedWorld(1002, [
      {
        code: readGifScript
          .replace("__maxBytes__", String(MAX_IMAGE_BYTES))
          .replace("__src__", () => JSON.stringify(srcURL)),
      },
    ]);
    return bytes instanceof ArrayBuffer ? Buffer.from(bytes) : null;
  } catch {
    // An <img> can show an image that CORS or CSP keeps the page from fetching.
    return contents.isDestroyed() ? null : readSourceImage(srcURL, true);
  }
}

async function decodeToPng(contents: Electron.WebContents, bytes: Buffer): Promise<Buffer> {
  const decoded: unknown = await contents.executeJavaScriptInIsolatedWorld(1002, [
    {
      code: decodeImageScript
        .replace("__maxBytes__", String(MAX_IMAGE_BYTES))
        .replace("__base64__", bytes.toString("base64")),
    },
  ]);
  if (!(decoded instanceof ArrayBuffer)) throw new Error("Image could not be decoded");
  return Buffer.from(decoded);
}

// copyImageAt also writes `<img src>` markup, which a copy of anything else does not leave behind.
async function clipboardHoldsStill(srcURL: string): Promise<boolean> {
  const [item] = await Electron.clipboard.read();
  if (!item?.types.includes("text/html")) return false;
  const html = await (await item.getType("text/html")).text();
  return html.includes(`src="${srcURL.replaceAll("&", "&amp;")}"`);
}

export async function copyContextMenuImage(
  contents: Electron.WebContents,
  params: Electron.ContextMenuParams,
  platform: NodeJS.Platform,
): Promise<void> {
  const frame = params.frame;
  if (contents.isDestroyed() || !frame || frame.isDestroyed()) return;
  const copy = ++latestCopy;
  const isCurrent = () => !contents.isDestroyed() && !frame.isDestroyed() && copy === latestCopy;
  const copyGif = async (gif: Buffer, ready?: () => Promise<void>) => {
    // Only the logical screen is decoded for the still, however many frames follow it.
    if (gif.byteLength < 10 || gif.readUInt16LE(6) * gif.readUInt16LE(8) > MAX_IMAGE_BYTES / 4) {
      throw new Error("Image dimensions exceed the size limit");
    }
    const png = await decodeToPng(contents, gif);
    if (png.byteLength > MAX_IMAGE_BYTES) throw new Error("PNG exceeded the size limit");
    await ready?.();
    if (isCurrent()) {
      await writeGif(copy, { gif, png, platform, fileName: fileNameFromUrl(params.srcURL) });
    }
  };
  if (frame === contents.mainFrame) {
    // The still is copied at once, while the image is still under the click; a GIF replaces it.
    contents.copyImageAt(params.x, params.y);
    const gif = await readMainFrameGif(contents, params.srcURL).catch(() => null);
    if (gif === null || !isCurrent()) return;
    // copyImageAt does not say when its still lands, and a large one takes a moment to encode.
    await copyGif(gif, async () => {
      for (let wait = 0; wait < 20 && isCurrent(); wait++) {
        if (await clipboardHoldsStill(params.srcURL)) return;
        await NodeTimersPromises.setTimeout(100);
      }
    });
    return;
  }

  const bytes = await readSourceImage(params.srcURL);
  if (bytes === null) return;
  if (isGif(bytes)) return copyGif(bytes);
  const dimensions = sourceDimensions(bytes, MAX_IMAGE_BYTES / 4);
  if (
    !dimensions ||
    dimensions.width <= 0 ||
    dimensions.height <= 0 ||
    dimensions.width * dimensions.height > MAX_IMAGE_BYTES / 4
  ) {
    throw new Error("Image dimensions exceed the size limit");
  }
  if (contents.isDestroyed() || frame.isDestroyed()) return;
  const image = Electron.nativeImage.createFromBuffer(bytes);
  const png = image.isEmpty() ? await decodeToPng(contents, bytes) : image.toPNG();
  if (png.byteLength > MAX_IMAGE_BYTES) throw new Error("PNG exceeded the size limit");
  if (isCurrent()) await writePng(copy, png);
}
