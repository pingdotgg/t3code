// oxlint-disable-next-line effecttsgo/node-builtin-import -- Native Electron clipboard file references require a temporary .gif file on disk.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Joins the temporary directory and sanitized .gif filename.
import * as NodePath from "node:path";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Waits for copyImageAt, which has no completion signal, outside any Effect.
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeURL from "node:url";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import * as Electron from "electron";
import { sourceDimensions } from "../preview/FaviconCapture.ts";
import decodeImageScript from "./decodeContextMenuImage.js?raw";
import readGifScript from "./readContextMenuGif.js?raw";

const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
const WINDOWS_RESERVED_FILE_STEM = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
// The clipboard is shared, so only the most recent Copy Image may write to it.
let latestCopy = 0;
let activeGifTempDir: string | null = null;
let clipboardWriteQueue: Promise<void> = Promise.resolve();

function enqueueClipboardWrite(copy: number, write: () => Promise<void>): Promise<void> {
  const run = clipboardWriteQueue.then(async () => {
    if (copy !== latestCopy) return;
    await write();
  });
  clipboardWriteQueue = run.catch(() => undefined);
  return run;
}

const osClipboardFormat = (name: string) => `electron application/osclipboard;format="${name}"`;
const isGif = (bytes: Uint8Array) => imageMimeTypeFromBytes(bytes) === "image/gif";

function hasSafeGifDimensions(bytes: Buffer): boolean {
  if (bytes.byteLength < 13 || !isGif(bytes)) return false;
  // Check the logical screen size rather than summing every frame, which rejects normal animated GIFs.
  const width = bytes.readUInt16LE(6);
  const height = bytes.readUInt16LE(8);
  return width > 0 && height > 0 && width * height <= MAX_IMAGE_BYTES / 4;
}

function sanitizeGifFileName(fileName?: string): string {
  const base = (fileName ?? "").split(/[\\/]/).at(-1) ?? "";
  const dot = base.lastIndexOf(".");
  const rawStem = dot > 0 ? base.slice(0, dot) : base;
  const cleaned = rawStem
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 64);
  const stem = cleaned.length === 0 || WINDOWS_RESERVED_FILE_STEM.test(cleaned) ? "image" : cleaned;
  return `${stem}.gif`;
}

function fileNameFromUrl(srcURL: string): string | undefined {
  try {
    const url = new URL(srcURL);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    const segment = url.pathname.split("/").at(-1);
    if (!segment) return undefined;
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  } catch {
    return undefined;
  }
}

// Win32 CF_HDROP payload: a 20-byte UTF-16LE DROPFILES header followed by a double-null-terminated path.
function dropFilesBuffer(filePath: string): Buffer {
  const pathBytes = Buffer.from(`${filePath}\0\0`, "utf16le");
  const buffer = Buffer.alloc(20 + pathBytes.byteLength);
  buffer.writeUInt32LE(20, 0);
  buffer.writeUInt32LE(1, 16);
  pathBytes.copy(buffer, 20);
  return buffer;
}

async function writeTempGifFile(
  gif: Buffer,
  fileName?: string,
): Promise<{ readonly dir: string; readonly filePath: string } | null> {
  let dir: string | null = null;
  try {
    dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3code-clipboard-gif-"));
    const filePath = NodePath.join(dir, sanitizeGifFileName(fileName));
    await NodeFSP.writeFile(filePath, gif, { mode: 0o600, flag: "wx" });
    return { dir, filePath };
  } catch {
    if (dir !== null) {
      await NodeFSP.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
    return null;
  }
}

// Chromium-based targets (Slack, Discord, T3 Code) paste animated GIFs from OS file references,
// while native apps read the raw GIF type and still-image apps fall back to PNG.
function gifClipboardItem(input: {
  readonly gif: Buffer;
  readonly png: Buffer;
  readonly platform: NodeJS.Platform;
  readonly filePath: string | null;
}): Electron.ClipboardItem {
  const gifBlob = new Blob([Uint8Array.from(input.gif)], { type: "image/gif" });
  const pngBlob = new Blob([Uint8Array.from(input.png)], { type: "image/png" });

  if (input.platform === "darwin") {
    return new Electron.ClipboardItem({
      [osClipboardFormat("com.compuserve.gif")]: gifBlob,
      ...(input.filePath !== null
        ? {
            [osClipboardFormat("public.file-url")]: new Blob(
              [NodeURL.pathToFileURL(input.filePath).href],
              { type: "text/plain" },
            ),
          }
        : {}),
      [osClipboardFormat("public.png")]: pngBlob,
    });
  }

  if (input.platform === "win32") {
    return new Electron.ClipboardItem({
      ...(input.filePath !== null
        ? {
            [osClipboardFormat("#15")]: new Blob([
              Uint8Array.from(dropFilesBuffer(input.filePath)),
            ]),
          }
        : {}),
      [osClipboardFormat("image/gif")]: gifBlob,
      "image/png": pngBlob,
    });
  }

  return new Electron.ClipboardItem({
    [osClipboardFormat("image/gif")]: gifBlob,
    ...(input.filePath !== null
      ? {
          [osClipboardFormat("text/uri-list")]: new Blob(
            [`${NodeURL.pathToFileURL(input.filePath).href}\r\n`],
            { type: "text/uri-list" },
          ),
        }
      : {}),
    [osClipboardFormat("image/png")]: pngBlob,
  });
}

async function writeGifClipboard(
  input: {
    readonly gif: Buffer;
    readonly png: Buffer;
    readonly platform: NodeJS.Platform;
    readonly fileName?: string | undefined;
  },
  copy: number,
  mayReplace: () => Promise<boolean> = async () => true,
): Promise<void> {
  const temp = await writeTempGifFile(input.gif, input.fileName);
  let committed = false;
  try {
    await enqueueClipboardWrite(copy, async () => {
      if (!(await mayReplace())) return;
      await Electron.clipboard.write([
        gifClipboardItem({
          gif: input.gif,
          png: input.png,
          platform: input.platform,
          filePath: temp?.filePath ?? null,
        }),
      ]);
      committed = true;
      const staleDir = activeGifTempDir;
      activeGifTempDir = temp?.dir ?? null;
      if (staleDir !== null && staleDir !== activeGifTempDir) {
        void NodeFSP.rm(staleDir, { recursive: true, force: true }).catch(() => undefined);
      }
    });
  } finally {
    if (!committed && temp !== null) {
      void NodeFSP.rm(temp.dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

function writePngClipboard(png: Uint8Array, copy: number): Promise<void> {
  return enqueueClipboardWrite(copy, () =>
    Electron.clipboard.write([
      new Electron.ClipboardItem({
        "image/png": new Blob([Uint8Array.from(png)], { type: "image/png" }),
      }),
    ]),
  );
}

export function copyPngToClipboard(png: Uint8Array): Promise<void> {
  return writePngClipboard(png, ++latestCopy);
}

export async function copySourceGif(input: {
  readonly gif: Buffer;
  readonly png: Buffer;
  readonly platform: NodeJS.Platform;
  readonly fileName?: string;
}): Promise<void> {
  const copy = ++latestCopy;
  await (isGif(input.gif) ? writeGifClipboard(input, copy) : writePngClipboard(input.png, copy));
}

async function readSourceImage(srcURL: string): Promise<Buffer> {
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
  return readImageBody(response);
}

async function readImageBody(response: Response, gifOnly = false): Promise<Buffer> {
  if (!response.ok || Number(response.headers.get("content-length")) > MAX_IMAGE_BYTES) {
    await response.body?.cancel();
    throw new Error("Image request failed or exceeded the size limit");
  }
  if (!response.body) throw new Error("Image response has no body");

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (gifOnly && byteLength === 0 && !isGif(chunk.value)) {
        await reader.cancel();
        throw new Error("Image is not a GIF");
      }
      byteLength += chunk.value.byteLength;
      if (byteLength > MAX_IMAGE_BYTES) {
        await reader.cancel();
        throw new Error("Image exceeded the size limit");
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, byteLength);
}

async function readMainFrameGif(
  contents: Electron.WebContents,
  srcURL: string,
): Promise<Buffer | null> {
  try {
    const bytes: unknown = await contents.executeJavaScriptInIsolatedWorld(1002, [
      {
        code: readGifScript
          .replace("__maxBytes__", String(MAX_IMAGE_BYTES))
          .replace("__src__", () => JSON.stringify(srcURL)),
      },
    ]);
    return bytes instanceof ArrayBuffer ? Buffer.from(bytes) : null;
  } catch (cause) {
    // An <img> can show an image that CORS or CSP keeps the page from fetching.
    if (contents.isDestroyed() || !/^https?:/i.test(srcURL)) throw cause;
    const response = await contents.session.fetch(srcURL, {
      credentials: "include",
      signal: AbortSignal.timeout(10_000),
    });
    return readImageBody(response, true);
  }
}

// copyImageAt also writes `<img src>` markup, which no later copy of anything else leaves behind.
async function clipboardHoldsImage(srcURL: string): Promise<boolean> {
  const [item] = await Electron.clipboard.read();
  if (!item?.types.includes("text/html")) return false;
  const html = await (await item.getType("text/html")).text();
  return html.includes(`src="${srcURL.replaceAll("&", "&amp;")}"`);
}

async function decodeImageToPng(contents: Electron.WebContents, bytes: Buffer): Promise<Buffer> {
  const decoded: unknown = await contents.executeJavaScriptInIsolatedWorld(1002, [
    {
      code: decodeImageScript
        .replace("__maxBytes__", String(MAX_IMAGE_BYTES))
        .replace("__base64__", bytes.toString("base64")),
    },
  ]);
  if (!(decoded instanceof ArrayBuffer)) throw new Error("Image could not be decoded");
  const png = Buffer.from(decoded);
  if (png.byteLength > MAX_IMAGE_BYTES) throw new Error("PNG exceeded the size limit");
  return png;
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
  const copyGif = (gif: Buffer, png: Buffer, mayReplace?: () => Promise<boolean>) =>
    writeGifClipboard(
      { gif, png, platform, fileName: fileNameFromUrl(params.srcURL) },
      copy,
      mayReplace,
    );

  if (frame === contents.mainFrame) {
    // Copy now, as a slow source must not hold back the image or land on top of a newer copy.
    // copyImageAt flattens a GIF, so replace its result only while the clipboard still holds it.
    await enqueueClipboardWrite(copy, async () => contents.copyImageAt(params.x, params.y));
    const gif = await readMainFrameGif(contents, params.srcURL).catch(() => null);
    if (gif === null || !hasSafeGifDimensions(gif) || !isCurrent()) return;
    const png = await decodeImageToPng(contents, gif);
    const holdsCopy = () => clipboardHoldsImage(params.srcURL);
    // copyImageAt does not report when it is done, and a large image takes a moment to encode.
    for (let wait = 0; wait < 20 && isCurrent() && !(await holdsCopy()); wait++) {
      await NodeTimersPromises.setTimeout(100);
    }
    if (isCurrent()) await copyGif(gif, png, holdsCopy);
    return;
  }

  const bytes = await readSourceImage(params.srcURL);
  if (isGif(bytes)) {
    if (!hasSafeGifDimensions(bytes)) throw new Error("Image dimensions exceed the size limit");
    if (!isCurrent()) return;
    const png = await decodeImageToPng(contents, bytes);
    if (isCurrent()) await copyGif(bytes, png);
    return;
  }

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
  const png = image.isEmpty() ? await decodeImageToPng(contents, bytes) : image.toPNG();
  if (png.byteLength > MAX_IMAGE_BYTES) throw new Error("PNG exceeded the size limit");
  if (contents.isDestroyed() || frame.isDestroyed() || copy !== latestCopy) return;
  await writePngClipboard(png, copy);
}
