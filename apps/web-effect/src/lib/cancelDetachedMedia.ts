import * as Mount from "effect/ui/Mount";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { focusFullscreenVideo } from "@t3tools/shared/videoFullscreenFocus";

/**
 * apps/web's cancelDetachedAudio and cancelDetachedVideo: removing an audio or video element
 * pauses it but leaves its download open. A mount's release can run before its node leaves the
 * document, so it checks after the patch finishes.
 */
export const cancelDetachedMedia = (media: HTMLMediaElement) =>
  queueMicrotask(() => {
    if (media.isConnected) return;
    if (playingAudio === media) playingAudio = null;
    media.removeAttribute("src");
    media.load();
  });

let playingAudio: HTMLMediaElement | null = null;

/**
 * apps/web's pauseOtherAudio: starting an audio file pauses the one already playing. A module
 * variable, not a document listener: a popped-out thread plays in its own document.
 */
export const pauseOtherAudio = (audio: HTMLMediaElement) => {
  if (playingAudio !== audio) playingAudio?.pause();
  playingAudio = audio;
};

/**
 * Cancels a removed element's download; an audio element also plays alone, and a fullscreen video
 * takes the keyboard.
 */
export const CancelDetachedMedia = Mount.makeStream(
  "CancelDetachedMedia",
  { args: {} },
  (media: HTMLMediaElement) =>
    Stream.callback<never>(() => {
      const play = () => pauseOtherAudio(media);
      const audio = media instanceof HTMLAudioElement;
      const video = media instanceof HTMLVideoElement ? media : null;
      const fullscreen = () => {
        if (video !== null) focusFullscreenVideo(video);
      };
      return Effect.acquireRelease(
        Effect.sync(() => {
          if (audio) media.addEventListener("play", play);
          media.addEventListener("fullscreenchange", fullscreen);
        }),
        () =>
          Effect.sync(() => {
            if (audio) media.removeEventListener("play", play);
            media.removeEventListener("fullscreenchange", fullscreen);
            cancelDetachedMedia(media);
          }),
      );
    }),
);
