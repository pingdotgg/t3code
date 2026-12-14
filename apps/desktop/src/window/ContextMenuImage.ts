import * as Electron from "electron";
import { sourceDimensions } from "../preview/FaviconCapture.ts";
import { isGif, writeClipboardImage } from "./ClipboardImage.ts";

const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
// The clipboard is shared, so only the most recent Copy Image may write to it.
let latestCopy = 0;

export async function copyContextMenuImage(
  contents: Electron.WebContents,
  params: Electron.ContextMenuParams,
  platform: NodeJS.Platform,
): Promise<void> {
  const frame = params.frame;
  if (contents.isDestroyed() || !frame || frame.isDestroyed()) return;
  const copy = ++latestCopy;
  if (frame === contents.mainFrame) {
    contents.copyImageAt(params.x, params.y);
    return;
  }
  const bytes = await readImage(params.srcURL);
  assertStillFits(bytes);
  if (contents.isDestroyed() || frame.isDestroyed()) return;
  await writeClipboardImage(
    platform,
    await decodePng(contents, bytes),
    bytes,
    () => !contents.isDestroyed() && !frame.isDestroyed() && copy === latestCopy,
  );
}

async function readImage(srcURL: string): Promise<Buffer> {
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
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, byteLength);
}

function assertStillFits(bytes: Buffer): void {
  // An animation's frames add up past any pixel budget, but only the first is decoded: the GIF's
  // canvas bounds that one.
  const dimensions = isGif(bytes)
    ? bytes.byteLength < 10
      ? null
      : { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) }
    : sourceDimensions(bytes, MAX_IMAGE_BYTES / 4);
  if (
    !dimensions ||
    dimensions.width <= 0 ||
    dimensions.height <= 0 ||
    dimensions.width * dimensions.height > MAX_IMAGE_BYTES / 4
  ) {
    throw new Error("Image dimensions exceed the size limit");
  }
}

/** Decodes one still PNG; of a GIF, only its first frame. */
async function decodePng(contents: Electron.WebContents, bytes: Buffer): Promise<Buffer> {
  // nativeImage may decode every frame of a GIF; createImageBitmap stops at the first.
  const image = isGif(bytes) ? null : Electron.nativeImage.createFromBuffer(bytes);
  let png: Buffer;
  if (!image || image.isEmpty()) {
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
    png = Buffer.from(decoded);
  } else {
    png = image.toPNG();
  }
  if (png.byteLength > MAX_IMAGE_BYTES) throw new Error("PNG exceeded the size limit");
  return png;
}
