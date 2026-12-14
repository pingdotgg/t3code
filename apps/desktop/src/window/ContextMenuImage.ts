// oxlint-disable effecttsgo/node-builtin-import -- Saves the copied GIF from Electron menu callbacks, outside the Effect runtime.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as Electron from "electron";
import { sourceDimensions } from "../preview/FaviconCapture.ts";

const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
// The clipboard is shared, so only the most recent Copy Image may write to it.
let latestCopy = 0;
let copiedGifDirectory: string | undefined;

// Chromium pastes clipboard images only as PNG, so a GIF goes on the clipboard as a file reference,
// like a copy from the file manager. Electron writes these only as raw OS formats.
const GIF_FILE_REFERENCE: Partial<
  Record<NodeJS.Platform, { readonly format: string; readonly encode: (path: string) => Blob }>
> = {
  darwin: {
    format: "public.file-url",
    encode: (path) => new Blob([NodeURL.pathToFileURL(path).href]),
  },
  linux: {
    format: "text/uri-list",
    encode: (path) => new Blob([`${NodeURL.pathToFileURL(path).href}\r\n`]),
  },
  win32: { format: "FileNameW", encode: (path) => new Blob([Buffer.from(`${path}\0`, "utf16le")]) },
};

const isGif = (bytes: Uint8Array) =>
  bytes.byteLength >= 6 && Buffer.from(bytes.subarray(0, 6)).toString("latin1").startsWith("GIF8");

/** Writes a PNG, plus a file holding the original GIF so a paste keeps its animation. */
export async function writeClipboardImage(
  platform: NodeJS.Platform,
  png: Uint8Array,
  gif?: Uint8Array,
): Promise<void> {
  const reference = gif && isGif(gif) ? GIF_FILE_REFERENCE[platform] : undefined;
  const previousDirectory = copiedGifDirectory;
  let fileReference: Record<string, Blob> = {};
  if (gif && reference) {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3code-copied-image-"));
    const path = NodePath.join(directory, "image.gif");
    await NodeFSP.writeFile(path, gif);
    copiedGifDirectory = directory;
    fileReference = {
      [`electron application/osclipboard;format="${reference.format}"`]: reference.encode(path),
    };
  }
  await Electron.clipboard.write([
    new Electron.ClipboardItem({
      "image/png": new Blob([Uint8Array.from(png)], { type: "image/png" }),
      ...fileReference,
    }),
  ]);
  // The clipboard no longer points at the last copied GIF once a newer one replaces it.
  if (previousDirectory && copiedGifDirectory !== previousDirectory) {
    await NodeFSP.rm(previousDirectory, { recursive: true, force: true });
  }
}

async function readImage(
  session: Electron.Session,
  srcURL: string,
  onlyGif: boolean,
): Promise<Buffer | null> {
  const url = new URL(srcURL);
  if (
    !["https:", "http:", "data:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    (url.protocol === "data:" && srcURL.length > MAX_IMAGE_BYTES * 3)
  ) {
    throw new Error("Unsupported image URL");
  }
  // The page's own session, so a preview's proxy serves the same image the page shows.
  const fetchImage = url.protocol === "data:" ? globalThis.fetch : session.fetch.bind(session);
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
  let sniffed = !onlyGif;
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
        if (!isGif(Buffer.concat(chunks, byteLength))) {
          await reader.cancel();
          return null;
        }
        sniffed = true;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = Buffer.concat(chunks, byteLength);
  return onlyGif && !isGif(bytes) ? null : bytes;
}

async function encodePng(contents: Electron.WebContents, bytes: Buffer): Promise<Buffer> {
  const image = Electron.nativeImage.createFromBuffer(bytes);
  if (!image.isEmpty()) return image.toPNG();
  const decoded: unknown = await contents.executeJavaScriptInIsolatedWorld(1002, [
    {
      code: `(async () => {
        const source = Uint8Array.from(atob("${bytes.toString("base64")}"), char => char.charCodeAt(0));
        const bitmap = await createImageBitmap(new Blob([source]));
        try {
          if (bitmap.width <= 0 || bitmap.height <= 0 || bitmap.width * bitmap.height > ${MAX_IMAGE_BYTES / 4}) {
            throw new Error("Image dimensions exceed the size limit");
          }
          const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
          const context = canvas.getContext("2d");
          if (!context) throw new Error("Image could not be decoded");
          context.drawImage(bitmap, 0, 0);
          const output = await canvas.convertToBlob({ type: "image/png" });
          if (output.size > ${MAX_IMAGE_BYTES}) throw new Error("PNG exceeded the size limit");
          return await output.arrayBuffer();
        } finally {
          bitmap.close();
        }
      })()`,
    },
  ]);
  if (!(decoded instanceof ArrayBuffer)) throw new Error("Image could not be decoded");
  return Buffer.from(decoded);
}

async function readClipboardHtml(): Promise<string | null> {
  const [item] = await Electron.clipboard.read();
  if (!item?.types.includes("text/html")) return null;
  const html = await item.getType("text/html");
  return html instanceof Blob ? html.text() : null;
}

export async function copyContextMenuImage(
  contents: Electron.WebContents,
  params: Electron.ContextMenuParams,
  platform: NodeJS.Platform,
): Promise<void> {
  const frame = params.frame;
  if (contents.isDestroyed() || !frame || frame.isDestroyed()) return;
  const copy = ++latestCopy;
  const stale = () => contents.isDestroyed() || frame.isDestroyed() || copy !== latestCopy;
  const copyBytes = async (bytes: Buffer, canWrite = async () => true) => {
    // The PNG fallback is a single frame, so a GIF is held to its canvas size, not its frame total.
    const dimensions = isGif(bytes)
      ? bytes.byteLength >= 13
        ? { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) }
        : null
      : sourceDimensions(bytes, MAX_IMAGE_BYTES / 4);
    if (
      !dimensions ||
      dimensions.width <= 0 ||
      dimensions.height <= 0 ||
      dimensions.width * dimensions.height > MAX_IMAGE_BYTES / 4
    ) {
      throw new Error("Image dimensions exceed the size limit");
    }
    if (stale()) return;
    const png = await encodePng(contents, bytes);
    if (png.byteLength > MAX_IMAGE_BYTES) throw new Error("PNG exceeded the size limit");
    if (stale() || !(await canWrite())) return;
    await writeClipboardImage(platform, png, bytes);
  };

  if (frame === contents.mainFrame) {
    contents.copyImageAt(params.x, params.y);
    if (!/^(https?|data):/i.test(params.srcURL)) return;
    // Chromium's copy keeps one GIF frame. A GIF replaces it only while that copy is still on the
    // clipboard, identified by the image markup Chromium writes with it.
    const copied = await readClipboardHtml();
    const gif = await readImage(contents.session, params.srcURL, true).catch(() => null);
    if (!gif || !copied) return;
    await copyBytes(gif, async () => (await readClipboardHtml()) === copied).catch(() => undefined);
    return;
  }
  const bytes = await readImage(contents.session, params.srcURL, false);
  if (bytes) await copyBytes(bytes);
}
