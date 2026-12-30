import {
  TEAM_RELAY_MAX_UPLOAD_BYTES,
  type TeamRelayAttachment,
} from "@t3tools/contracts/teamRelayChat";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";

/** Raster types a browser decodes safely; SVG can carry script, so it never renders inline. */
const PREVIEW_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
/** Legacy WS base64 cap when Ping files flag is off. */
const PREVIEW_MAX_BYTES = Math.min(20 * 1024 * 1024, TEAM_RELAY_MAX_UPLOAD_BYTES);
/** Streaming HTTP inline image preview cap when Ping files flag is on. */
const STREAMED_PREVIEW_MAX_BYTES = 20 * 1024 * 1024;
/** Decoded previews kept for the session, so scrolling back never fetches again. */
const CACHE_MAX_BYTES = 96 * 1024 * 1024;

export const isPreviewableImage = (attachment: TeamRelayAttachment, filesEnabled = false) =>
  PREVIEW_MIMES.has(attachment.mime.toLowerCase()) &&
  attachment.size > 0 &&
  attachment.size <= (filesEnabled ? STREAMED_PREVIEW_MAX_BYTES : PREVIEW_MAX_BYTES);

export interface TeamRelayImagePreview {
  readonly blob: Blob;
  readonly width: number;
  readonly height: number;
}

export type TeamRelayAttachmentFile = { readonly mime: string; readonly dataBase64: string };

/**
 * The image to show for downloaded bytes, or null when they are not the raster image the
 * message declared. Only the magic number counts: the blob store's content type is whatever
 * the uploader claimed, just like the message's.
 */
function previewBytes(
  attachment: TeamRelayAttachment,
  file: TeamRelayAttachmentFile,
): Uint8Array<ArrayBuffer> | null {
  const declared = attachment.mime.toLowerCase();
  if (!PREVIEW_MIMES.has(declared)) return null;
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = Uint8Array.from(atob(file.dataBase64), (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
  if (bytes.length === 0 || bytes.length > PREVIEW_MAX_BYTES) return null;
  return imageMimeTypeFromBytes(bytes) === declared ? bytes : null;
}

async function decodeSize(blob: Blob): Promise<{ width: number; height: number } | null> {
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    return image.naturalWidth > 0 && image.naturalHeight > 0
      ? { width: image.naturalWidth, height: image.naturalHeight }
      : null;
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

const settled = new Map<string, TeamRelayImagePreview | null>();
const pending = new Map<string, Promise<TeamRelayImagePreview | null>>();
let cachedBytes = 0;

function remember(key: string, preview: TeamRelayImagePreview | null) {
  settled.set(key, preview);
  cachedBytes += preview?.blob.size ?? 0;
  // Oldest first: Map keeps insertion order. A failure stays, so it is not retried on scroll.
  for (const [oldKey, old] of settled) {
    if (cachedBytes <= CACHE_MAX_BYTES || oldKey === key) break;
    if (old === null) continue;
    settled.delete(oldKey);
    cachedBytes -= old.blob.size;
  }
}

/** A preview already decoded this session; undefined when it has not been tried yet. */
export const cachedTeamRelayImagePreview = (key: string) => settled.get(key);

/** Downloads, checks and decodes one image once per session, however many rows ask. */
export function loadTeamRelayImagePreview(
  key: string,
  attachment: TeamRelayAttachment,
  download: (attachment: TeamRelayAttachment) => Promise<TeamRelayAttachmentFile | null>,
): Promise<TeamRelayImagePreview | null> {
  const done = settled.get(key);
  if (done !== undefined) return Promise.resolve(done);
  const inFlight = pending.get(key);
  if (inFlight) return inFlight;
  const load = (async () => {
    const file = await download(attachment).catch(() => null);
    const bytes = file ? previewBytes(attachment, file) : null;
    if (!bytes) return null;
    const blob = new Blob([bytes], { type: attachment.mime.toLowerCase() });
    const size = await decodeSize(blob);
    return size ? { blob, ...size } : null;
  })().then((preview) => {
    pending.delete(key);
    remember(key, preview);
    return preview;
  });
  pending.set(key, load);
  return load;
}

/** Downloads, checks and decodes one image once per session via signed HTTP URL (flag `files`). */
export function loadTeamRelayImagePreviewFromUrl(
  key: string,
  attachment: TeamRelayAttachment,
  resolveUrl: (attachment: TeamRelayAttachment) => Promise<string | null>,
): Promise<TeamRelayImagePreview | null> {
  const done = settled.get(key);
  if (done !== undefined) return Promise.resolve(done);
  const inFlight = pending.get(key);
  if (inFlight) return inFlight;
  const load = (async () => {
    const declared = attachment.mime.toLowerCase();
    if (!PREVIEW_MIMES.has(declared)) return null;
    const url = await resolveUrl(attachment).catch(() => null);
    if (!url) return null;
    const response = await fetch(url).catch(() => null);
    if (!response?.ok) return null;
    const buffer = await response.arrayBuffer().catch(() => null);
    if (!buffer || buffer.byteLength === 0 || buffer.byteLength > STREAMED_PREVIEW_MAX_BYTES)
      return null;
    const bytes = new Uint8Array(buffer);
    if (imageMimeTypeFromBytes(bytes) !== declared) return null;
    const blob = new Blob([bytes], { type: declared });
    const size = await decodeSize(blob);
    return size ? { blob, ...size } : null;
  })().then((preview) => {
    pending.delete(key);
    remember(key, preview);
    return preview;
  });
  pending.set(key, load);
  return load;
}

/** Test seam: forget every cached preview. */
export function resetTeamRelayImagePreviews() {
  settled.clear();
  pending.clear();
  cachedBytes = 0;
}

/**
 * Thumbnail size: the image's own aspect, no larger than the box and never upscaled. A tiny
 * image still gets a frame big enough to see and click; it sits centered inside.
 */
export function fitPreview(width: number, height: number, box = 360, min = 48) {
  const scale = Math.min(1, box / width, box / height);
  return {
    width: Math.max(min, Math.round(width * scale)),
    height: Math.max(min, Math.round(height * scale)),
  };
}
