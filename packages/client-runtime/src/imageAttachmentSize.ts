/**
 * Anthropic rejects an image over 2000px on a side once a request holds more than 20 images, and
 * Claude Code forwards images sent into a running turn unchanged, so one large paste breaks
 * every later request in that thread.
 */
export const IMAGE_ATTACHMENT_MAX_EDGE = 2000;

export type DownscalableImageMimeType = "image/png" | "image/jpeg";

export function downscalableImageMimeType(mimeType: string): DownscalableImageMimeType | null {
  const normalized = mimeType.toLowerCase();
  if (normalized === "image/png") return "image/png";
  if (normalized === "image/jpeg" || normalized === "image/jpg") return "image/jpeg";
  return null;
}

export function fitImageAttachmentSize(size: {
  readonly width: number;
  readonly height: number;
}): { width: number; height: number } | null {
  const longestEdge = Math.max(size.width, size.height);
  if (longestEdge <= IMAGE_ATTACHMENT_MAX_EDGE) return null;
  const scale = IMAGE_ATTACHMENT_MAX_EDGE / longestEdge;
  return {
    width: Math.max(1, Math.min(IMAGE_ATTACHMENT_MAX_EDGE, Math.round(size.width * scale))),
    height: Math.max(1, Math.min(IMAGE_ATTACHMENT_MAX_EDGE, Math.round(size.height * scale))),
  };
}

/** Complete JPEGs nearly always end here, so callers can skip reading the whole file. */
export function endsWithJpegEndMarker(tail: Uint8Array): boolean {
  return tail.at(-2) === 0xff && tail.at(-1) === 0xd9;
}

/**
 * Some providers reject a whole message over a JPEG that viewers still draw. Data after the end
 * marker is valid (motion photos), and an EXIF thumbnail has an end marker of its own.
 * Keep in sync with isTruncatedJpeg in apps/mobile-nitro/Modules/T3UIKit (Swift and Kotlin).
 */
export function isTruncatedJpeg(bytes: Uint8Array): boolean {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
  let offset = 2;
  for (;;) {
    offset = bytes.indexOf(0xff, offset);
    if (offset < 0 || offset + 1 >= bytes.length) return true;
    const marker = bytes[offset + 1]!;
    if (marker === 0xd9) return false;
    if (marker === 0xff) {
      offset += 1;
    } else if (marker <= 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      // Escaped scan bytes and restart markers have no length field.
      offset += 2;
    } else {
      if (offset + 3 >= bytes.length) return true;
      offset += 2 + ((bytes[offset + 2]! << 8) | bytes[offset + 3]!);
    }
  }
}
