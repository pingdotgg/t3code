import { LAN_GROUP_INLINE_IMAGE_TYPES } from "@t3tools/contracts";
import { HttpServerResponse } from "effect/http";

type InlineImageType = (typeof LAN_GROUP_INLINE_IMAGE_TYPES)[number];

const startsWith = (data: Uint8Array, bytes: ReadonlyArray<number>, at = 0) =>
  bytes.every((byte, index) => data[at + index] === byte);

/** The inline image type the bytes really are, whatever the uploader said. */
export function sniffInlineImageType(data: Uint8Array): InlineImageType | null {
  if (startsWith(data, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(data, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith(data, [0x47, 0x49, 0x46, 0x38]) && startsWith(data, [0x61], 5)) {
    return data[4] === 0x37 || data[4] === 0x39 ? "image/gif" : null;
  }
  if (startsWith(data, [0x52, 0x49, 0x46, 0x46]) && startsWith(data, [0x57, 0x45, 0x42, 0x50], 8)) {
    return "image/webp";
  }
  return null;
}

const FILE_NAME_MAX = 200;
const MIME_TYPE = /^[\w.+-]{1,60}\/[\w.+-]{1,60}$/;

/** The last part of a path, without characters a saved file or a header cannot carry. */
export function safeFileName(name: string): string {
  const base = name.split(/[\\/]/).at(-1) ?? "";
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f"<>:|?*]/g, "_")
    .replace(/^[\s.]+/, "")
    .trim()
    .slice(0, FILE_NAME_MAX);
  return cleaned === "" ? "file" : cleaned;
}

const isInlineImageType = (type: string): type is InlineImageType =>
  (LAN_GROUP_INLINE_IMAGE_TYPES as ReadonlyArray<string>).includes(type);

/**
 * The type a file is stored with: an inline image type only when its bytes are one; any other
 * claimed type is kept as a label, since such a file is only ever downloaded.
 */
export function storedMimeType(claimed: string, data: Uint8Array): string {
  const sniffed = sniffInlineImageType(data);
  if (sniffed !== null) return sniffed;
  const type = claimed.trim().toLowerCase();
  return MIME_TYPE.test(type) && !isInlineImageType(type) ? type : "application/octet-stream";
}

// A file never runs as a page on the origin that serves it.
const FILE_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; sandbox",
};

const encodeRfc5987 = (value: string) =>
  encodeURIComponent(value).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );

/**
 * A group file as an HTTP response: an image whose bytes are an inline type shows inline, anything
 * else downloads as bytes under its cleaned name.
 */
export function attachmentResponse(file: {
  readonly name: string;
  readonly data: Uint8Array;
}): HttpServerResponse.HttpServerResponse {
  const inline = sniffInlineImageType(file.data);
  const name = safeFileName(file.name);
  const asciiName = name.replace(/[^ -~]/g, "_").replace(/[\\"]/g, "_");
  return HttpServerResponse.uint8Array(file.data, {
    contentType: inline ?? "application/octet-stream",
    headers: {
      ...FILE_HEADERS,
      "content-disposition": `${inline === null ? "attachment" : "inline"}; filename="${asciiName}"; filename*=UTF-8''${encodeRfc5987(name)}`,
    },
  });
}

/** The file name a response from `attachmentResponse` carries. */
export function attachmentResponseName(contentDisposition: string | undefined): string {
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(contentDisposition ?? "")?.[1];
  if (encoded === undefined) return "file";
  try {
    return safeFileName(decodeURIComponent(encoded));
  } catch {
    return "file";
  }
}
