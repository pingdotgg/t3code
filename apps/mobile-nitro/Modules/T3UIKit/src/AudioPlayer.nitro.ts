import { Android, iOS, type HybridObject } from "nitro-core";

export * from "#nitro/AudioPlayer";

export interface AudioPlayerStatus {
  readonly isLoaded: boolean;
  readonly playing: boolean;
  readonly currentTime: number;
  readonly duration: number;
  readonly didJustFinish: boolean;
  readonly error: string;
}

/** Lazy native audio player (AVPlayer on iOS, MediaPlayer on Android) for AudioFilePreview. */
@iOS({ language: "swift", implementation: { className: "HybridAudioPlayer" } })
@Android({ language: "kotlin", implementation: { className: "HybridAudioPlayer" } })
export declare class AudioPlayer extends HybridObject {
  public constructor();
  load(url: string): void;
  play(): void;
  pause(): void;
  seek(seconds: number): void;
  release(): void;
  setOnStatus(listener: ((status: AudioPlayerStatus) => void) | undefined): void;
}
