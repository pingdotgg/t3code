import * as Electron from "electron";
import { sourceDimensions } from "../preview/FaviconCapture.ts";

const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
// The clipboard is shared, so only the most recent Copy Image may write to it.
let latestCopy = 0;

// Electron drops `image/gif` from a ClipboardItem; only a raw OS format keeps the original bytes.
const GIF_CLIPBOARD_FORMAT: Partial<Record<NodeJS.Platform, string>> = {
  darwin: "com.compuserve.gif",
  linux: "image/gif",
};

const isGif = (bytes: Uint8Array) =>
  bytes.byteLength >= 6 && Buffer.from(bytes.subarray(0, 6)).toString("latin1").startsWith("GIF8");

/** Writes a PNG, plus the original GIF where this OS can carry it so animation survives a paste. */
export async function writeClipboardImage(
  platform: NodeJS.Platform,
  png: Uint8Array,
  gif?: Uint8Array,
): Promise<void> {
  const gifFormat = GIF_CLIPBOARD_FORMAT[platform];
  await Electron.clipboard.write([
    new Electron.ClipboardItem({
      "image/png": new Blob([Uint8Array.from(png)], { type: "image/png" }),
      ...(gif && gifFormat && isGif(gif)
        ? {
            [`electron application/osclipboard;format="${gifFormat}"`]: new Blob(
              [Uint8Array.from(gif)],
              { type: "image/gif" },
            ),
          }
        : {}),
    }),
  ]);
}

async function readImage(srcURL: string, onlyGif: boolean): Promise<Buffer | null> {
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

export async function copyContextMenuImage(
  contents: Electron.WebContents,
  params: Electron.ContextMenuParams,
  platform: NodeJS.Platform,
): Promise<void> {
  const frame = params.frame;
  if (contents.isDestroyed() || !frame || frame.isDestroyed()) return;
  const copy = ++latestCopy;
  const isMainFrame = frame === contents.mainFrame;
  if (isMainFrame) {
    contents.copyImageAt(params.x, params.y);
    // Chromium copies one PNG frame; a GIF is read again below so its animation is kept.
    if (!/^(https?|data):/i.test(params.srcURL)) return;
  }

  const bytes = await readImage(params.srcURL, isMainFrame);
  if (!bytes) return;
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
  const png = await encodePng(contents, bytes);
  if (png.byteLength > MAX_IMAGE_BYTES) throw new Error("PNG exceeded the size limit");
  if (contents.isDestroyed() || frame.isDestroyed() || copy !== latestCopy) return;
  await writeClipboardImage(platform, png, bytes);
}
