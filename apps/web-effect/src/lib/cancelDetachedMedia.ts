import { Mount } from "effect/ui";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { setMediaAudible } from "./mediaAudible.ts";

/**
 * apps/web's cancelDetachedAudio and cancelDetachedVideo: removing an audio or video element
 * pauses it but leaves its download open. A mount's release can run before its node leaves the
 * document, so it checks after the patch finishes.
 */
export const cancelDetachedMedia = (media: HTMLMediaElement) =>
  queueMicrotask(() => {
    if (media.isConnected) return;
    if (media instanceof HTMLAudioElement) setMediaAudible(media, false);
    media.removeAttribute("src");
    media.load();
  });

export const CancelDetachedMedia = Mount.makeStream(
  "CancelDetachedMedia",
  { args: {} },
  (media: HTMLMediaElement) =>
    Stream.callback<never>(() =>
      Effect.acquireRelease(Effect.void, () => Effect.sync(() => cancelDetachedMedia(media))),
    ),
);
