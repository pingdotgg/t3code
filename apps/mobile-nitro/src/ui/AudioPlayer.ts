import { AudioPlayer, type AudioPlayerStatus } from "app-t3uikit";

export type { AudioPlayerStatus };

export function createAudioPlayer(): AudioPlayer {
  return new AudioPlayer();
}
