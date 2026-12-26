import type { AttachmentPreviewFile } from "./attachmentDownload";
import { extractVideoFrame, type VideoPosterFrame } from "./videoFrame";

interface CachedThumbnail {
  readonly frame: VideoPosterFrame;
  readonly contentKey: string | undefined;
}

const thumbnails = new Map<string, CachedThumbnail>();
const MAX_CACHED_THUMBNAILS = 32;
let pending: Promise<unknown> = Promise.resolve();

/**
 * `contentKey` names the video's bytes, so a frame known to show other bytes is not returned. The
 * frame of a local file has no key and stays valid once the file is uploaded.
 */
export function cachedVideoThumbnail(key: string, contentKey?: string): VideoPosterFrame | null {
  const cached = thumbnails.get(key);
  if (cached === undefined) return null;
  const known = contentKey !== undefined && cached.contentKey !== undefined;
  return known && cached.contentKey !== contentKey ? null : cached.frame;
}

export function loadVideoThumbnail(
  key: string,
  resolveSource: (
    signal: AbortSignal,
  ) => Promise<Pick<AttachmentPreviewFile, "uri" | "dispose"> | null>,
  signal: AbortSignal,
  contentKey?: string,
): Promise<VideoPosterFrame | null> {
  if (signal.aborted) return Promise.resolve(null);
  const cached = cachedVideoThumbnail(key, contentKey);
  if (cached) return Promise.resolve(cached);
  const load = pending
    .then(async () => {
      if (signal.aborted) return null;
      const cached = cachedVideoThumbnail(key, contentKey);
      if (cached) return cached;

      const source = await resolveSource(signal);
      if (!source) return null;
      try {
        if (signal.aborted) return null;
        // A started extraction finishes even if its reader leaves: its requests are already in
        // flight, and a re-signed URL for the same video replaces the reader, not the frame.
        const thumbnail = await extractVideoFrame(source.uri, contentKey);
        if (!thumbnail) return null;
        thumbnails.set(key, { frame: thumbnail, contentKey });
        if (thumbnails.size > MAX_CACHED_THUMBNAILS) {
          thumbnails.delete(thumbnails.keys().next().value!);
        }
        return thumbnail;
      } finally {
        source.dispose();
      }
    })
    .catch(() => null);
  pending = load;
  return load;
}
