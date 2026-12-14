import * as Electron from "electron";
import { sourceDimensions } from "../preview/FaviconCapture.ts";
import { isGif, writeClipboardImage } from "./ClipboardImage.ts";

const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
// The clipboard is shared, so only the most recent Copy Image may write to it.
let latestCopy = 0;

/**
 * Returns the Copy Image action for a context menu that is about to open.
 *
 * Chromium's own copy flattens a GIF to one frame, so a GIF in a page's top frame is copied from its
 * bytes. They are read here, as the menu opens, because the click cannot wait for them: Chromium finds
 * the image by position, and a late lookup would copy whatever has scrolled there since.
 */
export function prepareContextMenuImageCopy(
  contents: Electron.WebContents,
  params: Electron.ContextMenuParams,
  platform: NodeJS.Platform,
): { readonly ready: Promise<void>; readonly copy: () => Promise<void> } {
  const frame = params.frame;
  const inTopFrame = frame === contents.mainFrame;
  let gif: Buffer | null = null;
  const ready = inTopFrame
    ? readImage(contents, params.srcURL, true)
        .then((bytes) => {
          if (bytes) assertStillFits(bytes);
          gif = bytes;
        })
        // Any GIF that cannot be copied from its bytes is left to Chromium, as every other image is.
        .catch(() => undefined)
    : Promise.resolve();
  const copy = async () => {
    if (contents.isDestroyed() || !frame || frame.isDestroyed()) return;
    const id = ++latestCopy;
    if (inTopFrame && !gif) {
      contents.copyImageAt(params.x, params.y);
      return;
    }
    const bytes = gif ?? (await readImage(contents, params.srcURL, false));
    if (!bytes) return;
    assertStillFits(bytes);
    if (contents.isDestroyed() || frame.isDestroyed()) return;
    await writeClipboardImage(
      platform,
      await decodePng(contents, bytes),
      bytes,
      () => !contents.isDestroyed() && !frame.isDestroyed() && id === latestCopy,
    );
  };
  return { ready, copy };
}

/** Reads an image's bytes; with `gifOnly`, for a top frame, resolves null unless they are a GIF. */
async function readImage(
  contents: Electron.WebContents,
  srcURL: string,
  gifOnly: boolean,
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
  // A top frame already loaded the image with its session; an embedded page gets no credentials.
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
      // Decided on the first chunk, so that no other image is downloaded when a menu opens.
      if (gifOnly && byteLength === 0 && !isGif(chunk.value)) {
        await reader.cancel();
        return null;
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
  return gifOnly && byteLength === 0 ? null : Buffer.concat(chunks, byteLength);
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
