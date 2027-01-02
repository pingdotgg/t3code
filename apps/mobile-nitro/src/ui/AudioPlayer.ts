import { AudioPlayer, type AudioPlayerStatus } from "app-t3uikit";

export type { AudioPlayerStatus };

export function createAudioPlayer(): AudioPlayer {
  return new AudioPlayer();
}

let lastPlayed: AudioPlayer | null = null;

/** Starts a player and pauses the one started before it: native players do not stop each other. */
export function playAudio(player: AudioPlayer) {
  if (lastPlayed !== player) lastPlayed?.pause();
  lastPlayed = player;
  player.play();
}
