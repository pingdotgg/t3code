import * as Option from "effect/Option";
import * as Mime from "effect/http/Mime";

const IMAGE_EXTENSION_BY_MIME_TYPE: Record<string, string> = {
  "image/avif": ".avif",
  "image/bmp": ".bmp",
  "image/gif": ".gif",
  "image/heic": ".heic",
  "image/heif": ".heif",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/png": ".png",
  "image/svg+xml": ".svg",
  "image/tiff": ".tiff",
  "image/webp": ".webp",
};

export const SAFE_IMAGE_FILE_EXTENSIONS = new Set([
  ".avif",
  ".bmp",
  ".gif",
  ".heic",
  ".heif",
  ".ico",
  ".jpeg",
  ".jpg",
  ".png",
  ".svg",
  ".tiff",
  ".webp",
]);

function isBase64Char(code: number): boolean {
  return (
    (code >= 0x61 && code <= 0x7a) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x30 && code <= 0x39) ||
    code === 0x2b ||
    code === 0x2f ||
    code === 0x3d
  );
}

function isBase64Whitespace(code: number): boolean {
  return code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d || code === 0x20;
}

const BASE64_CHUNK_CHARS = 65_536;
const BASE64_SCRATCH = new Uint8Array((BASE64_CHUNK_CHARS / 4) * 3);

// setFromBase64 skips whitespace and accepts padding at any chunk end, so exact read/written
// counts are what prove the payload is contiguous base64. Node < 26 lacks it and falls back.
function isPlainBase64(payload: string): boolean {
  if (typeof BASE64_SCRATCH.setFromBase64 !== "function") return false;
  const len = payload.length;
  if (len === 0 || (len & 3) !== 0) return false;
  const pad =
    payload.charCodeAt(len - 1) === 0x3d ? (payload.charCodeAt(len - 2) === 0x3d ? 2 : 1) : 0;
  for (let offset = 0; offset < len; offset += BASE64_CHUNK_CHARS) {
    const end = Math.min(offset + BASE64_CHUNK_CHARS, len);
    const chunkLen = end - offset;
    const expected = (chunkLen >>> 2) * 3 - (end === len ? pad : 0);
    try {
      const { read, written } = BASE64_SCRATCH.setFromBase64(
        offset === 0 && end === len ? payload : payload.slice(offset, end),
        { lastChunkHandling: "loose" },
      );
      if (read !== chunkLen || written !== expected) return false;
    } catch {
      return false;
    }
  }
  return true;
}

// V8 regexes use the JS stack; scanning image payloads can overflow a deep fiber stack.
export function parseBase64DataUrl(
  dataUrl: string,
): { readonly mimeType: string; readonly base64: string } | null {
  const trimmed = dataUrl.trim();
  if (trimmed.slice(0, 5).toLowerCase() !== "data:") return null;

  const commaIndex = trimmed.indexOf(",");
  if (commaIndex === -1) return null;
  const header = trimmed.slice(5, commaIndex);
  if (header.length === 0) return null;

  const rawHeaderParts = header.split(";");
  if (!rawHeaderParts[0]?.trim()) return null;
  const headerParts: Array<string> = [];
  for (const part of rawHeaderParts) {
    const partTrimmed = part.trim();
    if (partTrimmed.length > 0) {
      headerParts.push(partTrimmed);
    }
  }
  if (headerParts.length < 2) {
    return null;
  }
  const trailingToken = headerParts.at(-1)?.toLowerCase();
  if (trailingToken !== "base64") {
    return null;
  }

  const mimeType = headerParts[0]?.toLowerCase();
  if (!mimeType || mimeType.includes("=")) return null;

  const payload = trimmed.slice(commaIndex + 1);
  if (isPlainBase64(payload)) return { mimeType, base64: payload };
  const runs: Array<string> = [];
  let runStart = -1;
  for (let index = 0; index < payload.length; index += 1) {
    const code = payload.charCodeAt(index);
    if (isBase64Char(code)) {
      if (runStart === -1) runStart = index;
      continue;
    }
    if (!isBase64Whitespace(code)) return null;
    if (runStart !== -1) {
      runs.push(payload.slice(runStart, index));
      runStart = -1;
    }
  }
  if (runStart !== -1) {
    runs.push(payload.slice(runStart));
  }
  const base64 = runs.length === 1 ? runs[0]! : runs.join("");
  if (base64.length === 0 || base64.length % 4 !== 0) return null;
  const firstPad = base64.indexOf("=");
  if (firstPad !== -1) {
    // Node silently truncates at the first =; allow only one or two trailing padding characters.
    if (base64.length - firstPad > 2) return null;
    for (let index = firstPad; index < base64.length; index += 1) {
      if (base64.charCodeAt(index) !== 0x3d) return null;
    }
  }

  return { mimeType, base64 };
}

export function inferImageExtension(input: { mimeType: string; fileName?: string }): string {
  const key = input.mimeType.toLowerCase();
  const fromMime = Object.hasOwn(IMAGE_EXTENSION_BY_MIME_TYPE, key)
    ? IMAGE_EXTENSION_BY_MIME_TYPE[key]
    : undefined;
  if (fromMime) {
    return fromMime;
  }

  const fromMimeExtension = Option.map(Mime.getExtension(input.mimeType), (ext) => `.${ext}`);
  if (Option.isSome(fromMimeExtension) && SAFE_IMAGE_FILE_EXTENSIONS.has(fromMimeExtension.value)) {
    return fromMimeExtension.value;
  }

  const fileName = input.fileName?.trim() ?? "";
  const extensionMatch = /\.([a-z0-9]{1,8})$/i.exec(fileName);
  const fileNameExtension = extensionMatch ? `.${extensionMatch[1]!.toLowerCase()}` : "";
  if (SAFE_IMAGE_FILE_EXTENSIONS.has(fileNameExtension)) {
    return fileNameExtension;
  }

  return ".bin";
}
