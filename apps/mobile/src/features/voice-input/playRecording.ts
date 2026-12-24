import { createAudioPlayer } from "expo-audio";

import { createAudioPlaybackSession, disposeAudioPlayer } from "../../lib/audioSession";

/** Plays a recording once. Ends early, without an error, when `signal` aborts. */
export async function playRecording(uri: string, signal: AbortSignal): Promise<void> {
  const player = createAudioPlayer(uri);
  const session = createAudioPlaybackSession(player);
  try {
    const finished = new Promise<void>((resolve, reject) => {
      signal.addEventListener("abort", () => resolve(), { once: true });
      player.addListener("playbackStatusUpdate", (status) => {
        if (status.didJustFinish) resolve();
        else if (status.error) reject(new Error(String(status.error)));
      });
    });
    if (!signal.aborted && (await session.play())) await finished;
  } finally {
    session.stop();
    disposeAudioPlayer(player);
  }
}
