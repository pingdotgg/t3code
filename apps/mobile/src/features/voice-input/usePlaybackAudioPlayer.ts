import {
  nextVoicePlaybackRate,
  type VoicePlaybackRate,
} from "@t3tools/client-runtime/voice-playback";
import { useReleasingSharedObjectWithLifecycle } from "expo";
import { createAudioPlayer, useAudioPlayerStatus } from "expo-audio";
import { useEffect, useRef, useState } from "react";
import { disposeAudioPlayer } from "../../lib/audioSession";

export function usePlaybackAudioPlayer(uri: string | null, voice: boolean) {
  // Keep the native ref alive until any pending activation and release finish.
  const player = useReleasingSharedObjectWithLifecycle(
    {
      factory: () => {
        const audio = createAudioPlayer(uri, { updateInterval: 500 });
        if (voice) audio.shouldCorrectPitch = true;
        return audio;
      },
      release: disposeAudioPlayer,
    },
    [uri, voice],
  );
  const status = useAudioPlayerStatus(player);
  const [rate, setRate] = useState<VoicePlaybackRate>(1);
  // Source resolution and audio session activation can outlive the render that started playback.
  const requestedRate = useRef<VoicePlaybackRate>(1);
  const ready = voice && status.isLoaded && !status.error;
  const playingRate = status.playing ? status.playbackRate : null;
  const applyRate = () => {
    if (voice) player.setPlaybackRate(requestedRate.current);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- apply changes made while buffering once the native player can honor them
  useEffect(() => {
    if (ready && (playingRate ?? player.playbackRate) !== requestedRate.current) applyRate();
  }, [ready, playingRate, player, applyRate]);

  const changeRate = () => {
    requestedRate.current = nextVoicePlaybackRate(requestedRate.current);
    if (ready) applyRate();
    setRate(requestedRate.current);
  };
  return { player, status, rate, changeRate, applyRate };
}
