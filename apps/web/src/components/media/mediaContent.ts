import { type M, getMessages, msg } from "gt-react";

import { translatableError } from "@t3tools/client-runtime/errors";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import { base64Bytes } from "~/lib/base64";

export type AttachPreviewFile = (readFile: () => Promise<File>) => Promise<void>;

/** Resolves web references without inheriting the desktop renderer's custom app scheme. */
export function resolveProtocolRelativeMediaUrl(src: string): string {
  if (!src.startsWith("//")) return src;
  const protocol =
    typeof window !== "undefined" && window.location.protocol === "http:" ? "http:" : "https:";
  return `${protocol}${src}`;
}

// Data URL escapes are raw bytes, not UTF-8, so `%89` must stay one byte.
function decodePercentBytes(payload: string) {
  const bytes = new TextEncoder().encode(payload);
  const percent = "%".charCodeAt(0);
  let write = bytes.indexOf(percent);
  if (write === -1) return bytes;
  for (let read = write; read < bytes.length; read++) {
    const byte = bytes[read]!;
    if (byte === percent && read + 2 < bytes.length) {
      const hex = String.fromCharCode(bytes[read + 1]!, bytes[read + 2]!);
      if (/^[0-9a-f]{2}$/i.test(hex)) {
        bytes[write++] = Number.parseInt(hex, 16);
        read += 2;
        continue;
      }
    }
    bytes[write++] = byte;
  }
  return bytes.subarray(0, write);
}

/** Decodes inline media locally; desktop connect-src omits `data:`, so fetch() cannot read it. */
function readDataUrlBlob(src: string, m: M): Blob {
  // A fragment is never part of the payload; a literal `#` in data must be escaped as `%23`.
  const url = src.split("#", 1)[0] ?? src;
  const comma = url.indexOf(",");
  const header = url.slice("data:".length, comma);
  const mimeType = (header.split(";", 1)[0] ?? "").trim();
  const payload = url.slice(comma + 1);
  try {
    if (comma < 0) throw translatableError(msg("Missing data URL payload."));
    const isBase64 = /;\s*base64\s*$/i.test(header);
    // Base64 text is ASCII, so any escape that is not valid UTF-8 is malformed anyway.
    const bytes = isBase64
      ? base64Bytes(payload.includes("%") ? decodeURIComponent(payload) : payload)
      : decodePercentBytes(payload);
    return new Blob([bytes], { type: mimeType || "text/plain" });
  } catch (cause) {
    throw new Error(m(msg("This inline media could not be decoded.")), { cause });
  }
}

async function fetchMediaBlob(src: string): Promise<Blob> {
  const response = await fetch(src).catch(() => null);
  if (response?.ok) return response.blob();
  // An <img> can show media that fetch() may not read (CORS, CSP, cookies); desktop reads it natively.
  const desktop = typeof window === "undefined" ? undefined : window.desktopBridge;
  const native =
    desktop && /^https?:/i.test(src) ? await desktop.readMedia(src).catch(() => null) : null;
  if (native && native.status >= 200 && native.status < 300) {
    return new Blob([new Uint8Array(native.data)], { type: native.mimeType });
  }
  // After the reads: the language can change while they wait on the network.
  const m = await getMessages();
  const status = native?.status ?? response?.status;
  if (status !== undefined)
    throw new Error(m(msg`The file could not be fetched (HTTP ${{ status }}).`));
  throw new Error(
    desktop
      ? m(msg("The file could not be fetched. Check the connection and try again."))
      : m(
          msg(
            "The file could not be fetched. The host may block browser access (CORS), or the connection may be unavailable.",
          ),
        ),
  );
}

export async function readMediaBlob(src: string): Promise<Blob> {
  const m = await getMessages();
  if (/^data:/i.test(src)) return readDataUrlBlob(src, m);
  const blob = await fetchMediaBlob(src);
  if (blob.type.split(";", 1)[0] === "text/html") {
    throw new Error(
      (await getMessages())(
        msg("This link returned a web page instead of media. Open the original URL."),
      ),
    );
  }
  return blob;
}

export async function downloadMedia(src: string, name: string): Promise<void> {
  const url = URL.createObjectURL(await readMediaBlob(src));
  try {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = name;
    anchor.click();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }
}

export async function isGifBlob(blob: Blob): Promise<boolean> {
  const head = new Uint8Array(await blob.slice(0, 6).arrayBuffer());
  return imageMimeTypeFromBytes(head) === "image/gif";
}

/**
 * Browsers only write PNG image files to the clipboard, so a GIF's own bytes travel as markup:
 * rich text targets show it animated, and T3's composer attaches it in place of the still.
 */
export async function mediaBlobToHtml(blob: Blob, name: string): Promise<Blob> {
  const type = (await isGifBlob(blob)) ? "image/gif" : blob.type;
  const reader = new FileReader();
  const read = new Promise<unknown>((resolve, reject) => {
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
  });
  reader.readAsDataURL(new Blob([blob], { type }));
  const image = document.createElement("img");
  image.src = String(await read);
  image.alt = name;
  return new Blob([image.outerHTML], { type: "text/html" });
}

export async function mediaBlobToPng(blob: Blob): Promise<Blob> {
  if (blob.type.split(";", 1)[0] === "image/png") return blob;

  const url = URL.createObjectURL(blob);
  const image = new Image();
  image.src = url;
  try {
    try {
      await image.decode();
    } catch (cause) {
      throw new Error(
        (await getMessages())(
          msg("The browser could not decode this image for copying. Try saving it instead."),
        ),
        { cause },
      );
    }
    const m = await getMessages();
    const { naturalWidth: width, naturalHeight: height } = image;
    if (width <= 0 || height <= 0 || width * height > 64_000_000) {
      throw new Error(
        m(msg("This image is too large or has no usable dimensions. Try saving it instead.")),
      );
    }
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error(m(msg("Image copying is unavailable in this browser.")));
    context.drawImage(image, 0, 0);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (png) =>
          png
            ? resolve(png)
            : reject(new Error(m(msg("The image could not be converted to PNG.")))),
        "image/png",
      );
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function readMediaPng(src: string): Promise<Blob> {
  return mediaBlobToPng(await readMediaBlob(src));
}
