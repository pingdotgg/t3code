import { translatableError } from "@t3tools/client-runtime/errors";
import { msg } from "gt-i18n";

import { desktopBridge } from "./desktop.ts";

// apps/web's mediaContent: how every media action (Save image, Copy image, a snapshot's copy,
// Add to chat) reads the bytes behind a preview.

// Data URL escapes are raw bytes, not UTF-8, so `%89` must stay one byte.
const decodePercentBytes = (payload: string) => {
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
};

/** Decodes inline media locally; desktop connect-src omits `data:`, so fetch() cannot read it. */
export const readDataUrlBlob = (src: string): Blob => {
  // A fragment is never part of the payload; a literal `#` in data must be escaped as `%23`.
  const url = src.split("#", 1)[0] ?? src;
  const comma = url.indexOf(",");
  const header = url.slice("data:".length, comma);
  const mimeType = (header.split(";", 1)[0] ?? "").trim();
  const payload = url.slice(comma + 1);
  try {
    if (comma < 0) throw new Error("Missing data URL payload.");
    const bytes = /;\s*base64\s*$/i.test(header)
      ? Uint8Array.from(atob(decodeURIComponent(payload)), (char) => char.charCodeAt(0))
      : decodePercentBytes(payload);
    return new Blob([bytes], { type: mimeType || "text/plain" });
  } catch {
    throw translatableError(msg("This inline media could not be decoded."));
  }
};

const fetchMediaBlob = async (src: string): Promise<Blob> => {
  const response = await fetch(src).catch(() => null);
  if (response?.ok) return response.blob();
  // An <img> can show media that fetch() may not read (CORS, CSP, cookies); desktop reads it natively.
  const native =
    desktopBridge && /^https?:/i.test(src)
      ? await desktopBridge.readMedia(src).catch(() => null)
      : null;
  if (native && native.status >= 200 && native.status < 300) {
    return new Blob([new Uint8Array(native.data)], { type: native.mimeType });
  }
  const status = native?.status ?? response?.status;
  if (status !== undefined) {
    throw translatableError(msg`The file could not be fetched (HTTP ${{ status }}).`);
  }
  throw translatableError(
    desktopBridge
      ? msg("The file could not be fetched. Check the connection and try again.")
      : msg(
          "The file could not be fetched. The host may block browser access (CORS), or the connection may be unavailable.",
        ),
  );
};

/** The media's bytes; a web page in their place is refused. Errors carry translatable text. */
export const readMediaBlob = async (src: string): Promise<Blob> => {
  if (/^data:/i.test(src)) return readDataUrlBlob(src);
  const blob = await fetchMediaBlob(src);
  if (blob.type.split(";", 1)[0] === "text/html") {
    throw translatableError(
      msg("This link returned a web page instead of media. Open the original URL."),
    );
  }
  return blob;
};
