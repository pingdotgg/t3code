import { AudioPlayer, type AudioPlayerStatus } from "app-t2uikit";

export type { AudioPlayerStatus };

export function createAudioPlayer(): AudioPlayer {
  return new AudioPlayer();
}
