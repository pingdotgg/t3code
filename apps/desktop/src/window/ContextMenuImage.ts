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
  if (frame !== contents.mainFrame) {
    await copyImageBytes(contents, frame, params, platform, copy, false);
    return;
  }
  // Chromium's own copy flattens a GIF to one frame, so a GIF is copied from its bytes instead.
  // It runs only when that is ruled out, never before: it finishes later and would replace the GIF.
  const copied = await copyImageBytes(contents, frame, params, platform, copy, true).catch(
    () => false,
  );
  if (copied || contents.isDestroyed() || frame.isDestroyed() || copy !== latestCopy) return;
  contents.copyImageAt(params.x, params.y);
}

/** Resolves false, having written nothing, when `gifOnly` is set and the image is not a GIF. */
async function copyImageBytes(
  contents: Electron.WebContents,
  frame: Electron.WebFrameMain,
  params: Electron.ContextMenuParams,
  platform: NodeJS.Platform,
  copy: number,
  gifOnly: boolean,
): Promise<boolean> {
  const url = new URL(params.srcURL);
  if (
    !["https:", "http:", "data:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    (url.protocol === "data:" && params.srcURL.length > MAX_IMAGE_BYTES * 3)
  ) {
    throw new Error("Unsupported image URL");
  }
  // The app's own page already loaded the image with its session; an embedded page gets no credentials.
  const fetchImage =
    url.protocol === "data:"
      ? globalThis.fetch
      : gifOnly
        ? contents.session.fetch.bind(contents.session)
        : Electron.net.fetch;
  const response = await fetchImage(url.href, {
    ...(gifOnly ? { credentials: "include" } : { credentials: "omit", redirect: "error" }),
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
      // Decided on the first chunk so that any other image is handed back without a full download.
      if (gifOnly && byteLength === 0 && !isGif(chunk.value)) {
        await reader.cancel();
        return false;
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
  if (gifOnly && byteLength === 0) return false;

  const bytes = Buffer.concat(chunks, byteLength);
  const dimensions = sourceDimensions(bytes, MAX_IMAGE_BYTES / 4);
  if (
    !dimensions ||
    dimensions.width <= 0 ||
    dimensions.height <= 0 ||
    dimensions.width * dimensions.height > MAX_IMAGE_BYTES / 4
  ) {
    throw new Error("Image dimensions exceed the size limit");
  }
  if (contents.isDestroyed() || frame.isDestroyed()) return true;
  const image = Electron.nativeImage.createFromBuffer(bytes);
  let png: Buffer;
  if (image.isEmpty()) {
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
  if (contents.isDestroyed() || frame.isDestroyed() || copy !== latestCopy) return true;
  await writeClipboardImage(platform, png, bytes);
  return true;
}
