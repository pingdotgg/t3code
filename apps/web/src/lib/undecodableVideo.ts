import { hasVideoTrack } from "@t3tools/client-runtime/video-track";

const checkedSources = new WeakMap<HTMLVideoElement, string>();

/**
 * Whether a playing video has a picture this browser cannot decode. Chromium then plays only the
 * audio and raises no media error. Call it from `onPlaying`: it reads the file, so loading a video
 * must not trigger it. Later calls for the same source answer false without reading again.
 */
export async function isPictureUndecodable(video: HTMLVideoElement): Promise<boolean> {
  const src = video.currentSrc;
  if (video.videoWidth > 0 || checkedSources.get(video) === src) return false;
  checkedSources.set(video, src);
  const undecodable = await hasVideoTrack(async (offset, length) => {
    const response = await fetch(src, {
      headers: { Range: `bytes=${offset}-${offset + length - 1}` },
      // The player's open download holds the HTTP cache entry and would stall this request.
      cache: "no-store",
    });
    if (response.status === 206) return response.arrayBuffer();
    await response.body?.cancel();
    return null;
  }).catch(() => false);
  return undecodable && video.isConnected && video.currentSrc === src && video.videoWidth === 0;
}
