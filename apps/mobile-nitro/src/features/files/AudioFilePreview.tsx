import { nextVoicePlaybackRate } from "@t3tools/client-runtime/voice-playback";
import { msg } from "gt-i18n";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useAppForeground } from "../../lib/screenState.ts";
import { useUnloadedAssetUrl } from "../../state/assets.ts";
import { createAudioPlayer, type AudioPlayerStatus } from "../../ui/AudioPlayer.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";

function formatTimestamp(seconds: number): string {
  const value = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  return `${Math.floor(value / 60)}:${String(value % 60).padStart(2, "0")}`;
}

const INITIAL_STATUS: AudioPlayerStatus = {
  isLoaded: false,
  playing: false,
  playbackRate: 1,
  currentTime: 0,
  duration: 0,
  didJustFinish: false,
  error: "",
};

/** apps/mobile's AudioFilePreview: lazy native audio player with −15s / Play / +15s controls. */
export function AudioFilePreview(props: {
  readonly url: string | null;
  readonly onRetry?: () => void;
  readonly voice?: boolean;
}) {
  const [attempt, setAttempt] = useState(0);
  const file = useUnloadedAssetUrl(props.url);
  return (
    <AudioFilePreviewSession
      key={`${file.url ?? ""}:${attempt}`}
      url={file.url}
      onLoaded={file.setLoaded}
      voice={props.voice === true}
      onRetry={() => {
        setAttempt((value) => value + 1);
        props.onRetry?.();
      }}
    />
  );
}

function AudioFilePreviewSession(props: {
  readonly url: string | null;
  readonly onLoaded: (loaded: boolean) => void;
  readonly voice: boolean;
  readonly onRetry: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const foreground = useAppForeground();
  const playerRef = useRef<ReturnType<typeof createAudioPlayer> | null>(null);
  const [status, setStatus] = useState<AudioPlayerStatus>(INITIAL_STATUS);
  // Native status can lag behind taps or report a fallback. Cycle from the last request.
  const requestedRate = useRef(1);
  const handleStatus = useEffectEvent((next: AudioPlayerStatus) => {
    setStatus(next);
    props.onLoaded(next.isLoaded && !next.error);
  });

  useEffect(() => {
    if (!props.url) return;
    const player = createAudioPlayer();
    playerRef.current = player;
    player.setOnStatus((next) => handleStatus(next));
    player.load(props.url);
    return () => {
      player.setOnStatus(undefined);
      player.pause();
      player.release();
      if (playerRef.current === player) playerRef.current = null;
    };
  }, [props.url]);

  useEffect(() => {
    if (!foreground) {
      playerRef.current?.pause();
    }
  }, [foreground]);

  const togglePlay = () => {
    const player = playerRef.current;
    if (!player) return;
    if (status.playing) {
      player.pause();
    } else {
      if (status.didJustFinish || (status.duration > 0 && status.currentTime >= status.duration)) {
        player.seek(0);
      }
      player.play();
    }
  };

  const seekBy = (delta: number) => {
    const player = playerRef.current;
    if (!player || !status.isLoaded) return;
    const target = Math.max(0, Math.min(status.duration, status.currentTime + delta));
    player.seek(target);
  };

  const progress =
    status.duration > 0 ? Math.max(0, Math.min(1, status.currentTime / status.duration)) : 0;

  return (
    <View
      layout={{
        flex: 1,
        alignItems: "center",
        justifyContent: "center",
        gap: 20,
        paddingLeft: 24,
        paddingRight: 24,
      }}
    >
      <View layout={{ width: "100%", maxWidth: 300, gap: 8 }}>
        <View
          layout={{ height: 4, flexDirection: "row", overflow: "hidden" }}
          style={{ background: theme.subtle, cornerRadius: 2 }}
        >
          <View
            layout={{ flex: progress }}
            style={{ background: theme.primary, cornerRadius: 2 }}
          />
          <View layout={{ flex: 1 - progress }} />
        </View>
        <Text fontSize={13} color={theme.muted} textAlign="center">
          {`${formatTimestamp(status.currentTime)} / ${formatTimestamp(status.duration)}`}
        </Text>
      </View>

      <View layout={{ flexDirection: "row", alignItems: "center", gap: 16 }}>
        <Button label="−15s" tone="text" disabled={!status.isLoaded} onPress={() => seekBy(-15)} />
        <Button
          label={
            status.playing
              ? m(msg("Pause"))
              : !status.isLoaded
                ? m(msg("Loading…"))
                : m(msg("Play"))
          }
          tone="secondary"
          disabled={!status.isLoaded}
          onPress={togglePlay}
        />
        <Button label="+15s" tone="text" disabled={!status.isLoaded} onPress={() => seekBy(15)} />
      </View>

      {props.voice && !status.error ? (
        <View layout={{ alignItems: "center" }}>
          <Button
            label={m(msg("Playback speed")) + " · " + status.playbackRate + "×"}
            tone="secondary"
            disabled={!status.isLoaded}
            onPress={() => {
              requestedRate.current = nextVoicePlaybackRate(requestedRate.current);
              playerRef.current?.setPlaybackRate(requestedRate.current);
            }}
          />
        </View>
      ) : null}

      {status.error ? (
        <View layout={{ alignItems: "center", gap: 12 }}>
          <Text fontSize={14} color={theme.foreground} textAlign="center" numberOfLines={0}>
            {m(msg("This audio could not be played. Try again or save it to open in another app."))}
          </Text>
          <Button label={m(msg("Try again"))} tone="secondary" onPress={props.onRetry} />
        </View>
      ) : null}
    </View>
  );
}
