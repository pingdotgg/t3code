import { createAudioPlayer } from "expo-audio";

import { createAudioPlaybackSession, disposeAudioPlayer } from "../../lib/audioSession";

/** Plays a recording once. Ends early, without an error, when `signal` aborts. */
export async function playRecording(uri: string, signal: AbortSignal): Promise<void> {
  const player = createAudioPlayer(uri);
  let interrupted = () => {};
  const session = createAudioPlaybackSession(player, false, (requested) => {
    if (!requested) interrupted();
  });
  try {
    const finished = new Promise<void>((resolve, reject) => {
      // A call or another app can take the audio, after which nothing else reports an end.
      interrupted = resolve;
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
