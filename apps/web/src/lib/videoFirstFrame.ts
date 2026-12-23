const HAVE_CURRENT_DATA = 2;

export function prepareVideoFirstFrame(
  video: Pick<
    HTMLVideoElement,
    "autoplay" | "currentTime" | "duration" | "paused" | "played" | "readyState" | "seeking" | "src"
  >,
): void {
  if (
    video.autoplay ||
    !video.paused ||
    video.seeking ||
    video.currentTime !== 0 ||
    video.played.length > 0 ||
    video.readyState >= HAVE_CURRENT_DATA ||
    !Number.isFinite(video.duration) ||
    video.duration <= 0
  ) {
    return;
  }

  const fragment = video.src.split("#", 2)[1];
  if (fragment && new URLSearchParams(fragment).has("t")) return;

  try {
    // Seeking to 0 nudges WebKit to decode frame 0 under preload="metadata" without advancing playback.
    video.currentTime = 0;
  } catch {
    // A rejected preview seek must leave the native Play control usable.
  }
}
