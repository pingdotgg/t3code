import type { VideoPosterFrame } from "./videoThumbnails";

const POSTER_EDGE = 480;

/**
 * expo-video opens the video twice for one frame here, once in its player and once in the decoder,
 * and both stream ahead. On mobile data that costs megabytes for each poster.
 */
export async function extractVideoFrame(
  uri: string,
  contentKey: string | undefined,
): Promise<VideoPosterFrame | null> {
  const { Image } = await import("expo-image");
  const cacheKey = contentKey === undefined ? undefined : `video-poster:${contentKey}`;
  const stored = cacheKey === undefined ? null : await Image.readFromCacheAsync(cacheKey);
  if (stored !== null) return stored;

  const { requireNativeModule } = await import("expo");
  const { File } = await import("expo-file-system");
  const file = new File(
    await requireNativeModule<{ extract(url: string, maxEdge: number): Promise<string> }>(
      "T3VideoPoster",
    ).extract(uri, POSTER_EDGE),
  );
  try {
    // A full disk costs the next visit a download, not this one its poster.
    if (cacheKey !== undefined) {
      await Image.writeToCacheAsync(file.uri, cacheKey).catch(() => undefined);
    }
    return await Image.loadAsync(file.uri);
  } finally {
    file.delete();
  }
}
