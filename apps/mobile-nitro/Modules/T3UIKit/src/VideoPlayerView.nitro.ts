import { Android, iOS } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/VideoPlayerView";

/** Native video player (AVPlayerViewController on iOS, VideoView on Android). */
@iOS({ language: "swift", implementation: { className: "HybridVideoPlayerView" } })
@Android({ language: "kotlin", implementation: { className: "HybridVideoPlayerView" } })
export declare class VideoPlayerView extends View {
  public constructor();
  /** Signed HTTP/HTTPS URL or local `file://` URI. A new value loads that video from the start. */
  url: string;
  /**
   * The current address of the video in `url`, which differs once a signed URL has been renewed.
   * Playback is left alone; the player opens this address if it has to open the video again.
   */
  renewedUrl: string;
  autoplay: boolean;
  muted: boolean;
  loop: boolean;
  showsControls: boolean;
  play(): void;
  pause(): void;
  setOnReady(
    listener: ((width: number, height: number, durationSec: number) => void) | undefined,
  ): void;
  setOnError(listener: ((message: string) => void) | undefined): void;
}
