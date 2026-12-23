import type { EnvironmentId } from "@t3tools/contracts";
import { Button } from "../../components/ui/Button";
import { T, useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useState } from "react";
import { AppState, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { useFullscreenVideoOpen, useMediaAudioSessionHold } from "../../lib/videoAudioSession";
import { createAudioPlaybackSession } from "../../lib/audioSession";
import { useNewSession } from "../../state/assets";
import { usePlaybackAudioPlayer } from "../voice-input/usePlaybackAudioPlayer";

function timestamp(seconds: number) {
  const value = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  return `${Math.floor(value / 60)}:${String(value % 60).padStart(2, "0")}`;
}

export function AudioFilePreview(props: {
  uri: string;
  voice?: boolean;
  environmentId: EnvironmentId | null;
  onRetry: () => void;
  /** Follows whether the file can play, as it can also fail later. */
  onLoaded?: (isLoaded: boolean) => void;
}) {
  const { player, status, rate, changeRate } = usePlaybackAudioPlayer(
    props.uri,
    props.voice === true,
  );
  const gt = useGT();
  const [playbackRequested, setPlaybackRequested] = useState(false);
  const playback = createAudioPlaybackSession(player, false, setPlaybackRequested);
  const [seekError, setSeekError] = useState(false);
  const isLoaded = status.isLoaded && !status.error;
  useNewSession(props.environmentId, () => {
    if (!isLoaded) props.onRetry();
  });
  const handleLoaded = useEffectEvent((loaded: boolean) => props.onLoaded?.(loaded));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reports the native player's status, which has no event for it
  useEffect(() => handleLoaded(isLoaded), [isLoaded]);
  // Video teardown deactivates the shared iOS session, which would stop this player.
  useMediaAudioSessionHold(status.playing);
  const fullscreenVideoOpen = useFullscreenVideoOpen();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the shared audio session in step with the native player status and fullscreen video
  useEffect(() => {
    if (fullscreenVideoOpen || status.didJustFinish || status.error) playback.pause();
    else playback.playingChanged(status.playing);
  }, [fullscreenVideoOpen, status.didJustFinish, status.error, status.playing, playback]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to AppState to pause playback in the background, and pauses on cleanup
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state !== "active") playback.pause();
    });
    return () => {
      subscription.remove();
      playback.pause();
    };
  }, [playback]);
  const seek = (seconds: number) => {
    setSeekError(false);
    void player.seekTo(seconds).catch(() => setSeekError(true));
  };
  return (
    <View className="flex-1 items-center justify-center gap-5 p-6">
      <Text className="text-foreground-muted">
        {timestamp(status.currentTime)} / {timestamp(status.duration)}
      </Text>
      <View className="flex-row items-center gap-4">
        <Button
          label="−15s"
          tone="text"
          accessibilityLabel={gt`Back 15 seconds`}
          disabled={!status.isLoaded}
          onPress={() => seek(Math.max(0, status.currentTime - 15))}
        />
        <Button
          label={
            playbackRequested || status.playing
              ? gt`Pause`
              : !status.isLoaded
                ? gt`Loading…`
                : gt`Play`
          }
          tone="secondary"
          disabled={!status.isLoaded && !playbackRequested}
          onPress={() => {
            if (status.playing || playback.requested) playback.pause();
            else {
              setSeekError(false);
              void playback
                .play(
                  status.didJustFinish || status.currentTime >= status.duration
                    ? () => player.seekTo(0)
                    : undefined,
                )
                .catch(() => setSeekError(true));
            }
          }}
        />
        <Button
          label="+15s"
          tone="text"
          accessibilityLabel={gt`Forward 15 seconds`}
          disabled={!status.isLoaded}
          onPress={() => seek(Math.min(status.duration, status.currentTime + 15))}
        />
      </View>
      {props.voice && !status.error ? (
        <View className="items-center">
          <Button
            label={gt`Playback speed: ${{ speed: String(rate) }}×`}
            disabled={!isLoaded}
            onPress={changeRate}
          />
        </View>
      ) : null}
      {status.error || seekError ? (
        <View className="items-center gap-3">
          <Text className="text-center text-foreground">
            <T>This audio could not be played. Try again or save it to open in another app.</T>
          </Text>
          <View className="items-center">
            <Button label={gt`Try again`} tone="secondary" onPress={props.onRetry} />
          </View>
        </View>
      ) : null}
    </View>
  );
}
