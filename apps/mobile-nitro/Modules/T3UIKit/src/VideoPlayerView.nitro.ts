import { Android, iOS } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/VideoPlayerView";

/** Native video player (AVPlayerViewController on iOS, VideoView on Android). */
@iOS({ language: "swift", implementation: { className: "HybridVideoPlayerView" } })
@Android({ language: "kotlin", implementation: { className: "HybridVideoPlayerView" } })
export declare class VideoPlayerView extends View {
  public constructor();
  /** Signed HTTP/HTTPS URL or local `file://` URI. */
  url: string;
  autoplay: boolean;
  muted: boolean;
  loop: boolean;
  showsControls: boolean;
  play(): void;
  pause(): void;
  copyVideoFrame(): Promise<void>;
  cancelVideoFrameCopy(): void;
  /** Android reports a 0 x 0 size when it can only play the sound. */
  setOnReady(
    listener: ((width: number, height: number, durationSec: number) => void) | undefined,
  ): void;
  setOnError(listener: ((message: string) => void) | undefined): void;
}
