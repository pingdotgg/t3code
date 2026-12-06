import { useIsFocused } from "@react-navigation/native";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useAudioPlayerStatus } from "expo-audio";
import { useGT, useMessages } from "gt-react-native";
import { useContext, useEffect, useRef, useState } from "react";
import { AppState, Pressable, View } from "react-native";
import type { FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { filePreviewKey } from "../../lib/filePreviewGallery";
import { PierreEntryIcon } from "../../components/PierreEntryIcon";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { useFullscreenVideoOpen, useMediaAudioSessionHold } from "../../lib/videoAudioSession";
import { useRefreshAssetUrl } from "../../state/assets";
import { ThreadMediaRetainContext, ThreadMediaVisibleContext } from "./ThreadMarkdownVideo";
import {
  acquireAudioSession,
  activateAudioSession,
  isAudioSessionOwner,
  pauseAudioPlayer,
  releaseAudioSession,
} from "../../lib/audioSession";
import { usePlaybackAudioPlayer } from "../voice-input/usePlaybackAudioPlayer";

type PreviewProps = {
  readonly source: FilePreviewSource;
  readonly sizeBytes?: number;
  readonly onOpen: () => void;
  readonly onPlaybackStart?: () => void;
  readonly onLongPress?: () => void;
};

function FileCardHeader(props: PreviewProps) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt`Open ${{ name: props.source.name }}`}
      onPress={props.onOpen}
      onLongPress={props.onLongPress}
      className="h-[72px] flex-row items-center gap-3 p-3 active:bg-subtle"
    >
      <View className="h-12 w-10 shrink-0 items-center justify-center rounded-lg bg-subtle">
        <PierreEntryIcon path={props.source.name ?? "file"} kind="file" size={26} />
      </View>
      <View className="min-w-0 flex-1 gap-1">
        <Text className="text-sm font-t3-medium text-foreground" numberOfLines={1}>
          {props.source.name}
        </Text>
        <Text className="text-xs text-foreground-muted" numberOfLines={1}>
          {props.sizeBytes !== undefined
            ? gt`Audio · ${{ size: formatAttachmentSize(props.sizeBytes, messages, locale) }}`
            : gt`Audio`}
        </Text>
      </View>
      <SymbolView name="chevron.right" size={12} tintColorClassName="accent-foreground-muted" />
    </Pressable>
  );
}

function timestamp(seconds: number) {
  const value = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  return `${Math.floor(value / 60)}:${String(value % 60).padStart(2, "0")}`;
}

function InlineAudio(
  props: PreviewProps & {
    readonly resolveUri: () => Promise<string | null>;
    readonly onPlaybackActivityChange?: (active: boolean) => void;
  },
) {
  const gt = useGT();
  const { onPlaybackActivityChange } = props;
  // An empty source keeps native buffering off until the user explicitly plays.
  const player = usePlaybackAudioPlayer(null);
  const status = useAudioPlayerStatus(player);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const active = useRef(true);
  const requestGeneration = useRef(0);
  const playRequested = useRef(false);
  const audioToken = useRef<ReturnType<typeof acquireAudioSession> | null>(null);
  const [playbackRequested, setPlaybackRequested] = useState(false);
  const requestPlayback = (requested: boolean) => {
    playRequested.current = requested;
    setPlaybackRequested(requested);
    if (!requested) {
      requestGeneration.current += 1;
      setLoading(false);
      if (audioToken.current) {
        void releaseAudioSession(audioToken.current).catch(() => {});
        audioToken.current = null;
      }
    }
  };
  useMediaAudioSessionHold(status.playing);
  const fullscreenVideoOpen = useFullscreenVideoOpen();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drops the play request on fullscreen video, finish or error, and pauses the player for fullscreen
  useEffect(() => {
    if (fullscreenVideoOpen || status.didJustFinish || status.error) {
      // oxlint-disable-next-line react/set-state-in-effect -- Native completion and fullscreen takeover invalidate the pending playback request.
      requestPlayback(false);
    }
    if (status.didJustFinish || status.error) onPlaybackActivityChange?.(false);
    if (fullscreenVideoOpen) pauseAudioPlayer(player);
  }, [
    fullscreenVideoOpen,
    status.didJustFinish,
    status.error,
    player,
    requestPlayback,
    onPlaybackActivityChange,
  ]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to AppState to pause audio in the background and releases the audio session on cleanup
  useEffect(() => {
    active.current = true;
    const subscription = AppState.addEventListener("change", (state) => {
      if (state !== "active") {
        requestPlayback(false);
        pauseAudioPlayer(player);
      }
    });
    return () => {
      active.current = false;
      playRequested.current = false;
      requestGeneration.current += 1;
      if (audioToken.current) {
        void releaseAudioSession(audioToken.current).catch(() => {});
        audioToken.current = null;
      }
      subscription.remove();
    };
  }, [player, requestPlayback]);
  const toggle = () => {
    if (status.playing || playRequested.current) {
      requestPlayback(false);
      return pauseAudioPlayer(player);
    }
    const token = acquireAudioSession(
      "playback",
      () => {
        requestPlayback(false);
        pauseAudioPlayer(player);
      },
      () => {
        try {
          pauseAudioPlayer(player);
        } catch {}
      },
    );
    if (!isAudioSessionOwner(token)) return;
    props.onPlaybackStart?.();
    onPlaybackActivityChange?.(true);
    audioToken.current = token;
    requestPlayback(true);
    const generation = ++requestGeneration.current;
    const isCurrentRequest = () =>
      active.current &&
      playRequested.current &&
      requestGeneration.current === generation &&
      isAudioSessionOwner(token);
    setLoading(true);
    setError(false);
    void Promise.resolve()
      .then(async () => {
        if (!isCurrentRequest()) return;
        if (!status.isLoaded || status.error) {
          const uri = await props.resolveUri();
          if (!isCurrentRequest() || AppState.currentState !== "active") return;
          if (!uri) {
            requestPlayback(false);
            onPlaybackActivityChange?.(false);
            setError(true);
            return;
          }
          player.replace({ uri });
        } else if (status.didJustFinish || status.currentTime >= status.duration) {
          await player.seekTo(0);
        }
        if (!isCurrentRequest() || AppState.currentState !== "active") return;
        await activateAudioSession(token);
        if (isCurrentRequest() && AppState.currentState === "active") player.play();
      })
      .catch(() => {
        if (isCurrentRequest()) {
          requestPlayback(false);
          onPlaybackActivityChange?.(false);
          setError(true);
        }
      })
      .finally(() => {
        if (isCurrentRequest()) setLoading(false);
      });
  };
  const progress =
    status.duration > 0 ? Math.min(1, Math.max(0, status.currentTime / status.duration)) : 0;
  const playing = playbackRequested || status.playing;
  const busy = loading || (playbackRequested && status.isBuffering);
  const [barWidth, setBarWidth] = useState(0);
  const seekToSeconds = (seconds: number) => {
    if (!status.isLoaded || status.duration <= 0) return;
    const clamped = Math.min(status.duration, Math.max(0, seconds));
    void player.seekTo(clamped);
  };
  const seekToOffset = (locationX: number) => {
    if (barWidth <= 0) return;
    const ratio = Math.min(1, Math.max(0, locationX / barWidth));
    seekToSeconds(ratio * status.duration);
  };
  const seekStepSeconds = status.duration > 0 ? Math.max(5, Math.round(status.duration * 0.1)) : 5;
  return (
    <>
      <FileCardHeader
        {...props}
        onOpen={() => {
          requestPlayback(false);
          pauseAudioPlayer(player);
          props.onOpen();
        }}
      />
      <View className="h-14 flex-row items-center gap-3 px-3 pb-2">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={
            playing ? gt`Pause audio` : error || status.error ? gt`Retry audio` : gt`Play audio`
          }
          accessibilityState={{ busy }}
          onPress={toggle}
          className="h-11 w-11 items-center justify-center rounded-lg bg-subtle"
        >
          <SymbolView
            name={playing ? "pause" : "play"}
            size={18}
            tintColorClassName="accent-foreground"
          />
        </Pressable>
        <View className="min-w-0 flex-1 gap-2">
          <Pressable
            accessibilityRole="adjustable"
            accessibilityLabel={gt`Audio progress`}
            accessibilityValue={{ min: 0, max: status.duration || 0, now: status.currentTime }}
            accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
            onAccessibilityAction={(event) => {
              if (event.nativeEvent.actionName === "increment") {
                seekToSeconds(status.currentTime + seekStepSeconds);
              } else if (event.nativeEvent.actionName === "decrement") {
                seekToSeconds(status.currentTime - seekStepSeconds);
              }
            }}
            disabled={!status.isLoaded || status.duration <= 0}
            hitSlop={{ top: 14, bottom: 14, left: 4, right: 4 }}
            onLayout={(event) => setBarWidth(event.nativeEvent.layout.width)}
            onPress={(event) => seekToOffset(event.nativeEvent.locationX)}
            className="h-1.5 overflow-hidden rounded-full bg-subtle"
          >
            <View className="h-1.5 bg-foreground-muted" style={{ width: `${progress * 100}%` }} />
          </Pressable>
          <Text className="text-xs tabular-nums text-foreground-muted" numberOfLines={1}>
            {error || status.error
              ? gt`Unavailable · tap play to retry`
              : busy
                ? gt`Loading…`
                : `${timestamp(status.currentTime)} / ${status.isLoaded ? timestamp(status.duration) : "--:--"}`}
          </Text>
        </View>
      </View>
    </>
  );
}

function VisibleFilePreview(
  props: PreviewProps & { readonly onPlaybackActivityChange?: (active: boolean) => void },
) {
  // Each mounted preview owns its source; feed streaming must not restart a fetch or player.
  const [source] = useState(props.source);
  const refresh = useRefreshAssetUrl(
    "environmentId" in source ? source.environmentId : null,
    "resource" in source ? source.resource : null,
  );
  const resolveUri = () => ("uri" in source ? Promise.resolve(source.uri) : refresh());
  return <InlineAudio {...props} resolveUri={resolveUri} />;
}

export function ThreadInlineFilePreview(props: PreviewProps) {
  const visible = useContext(ThreadMediaVisibleContext);
  const focused = useIsFocused();
  const retainRow = useContext(ThreadMediaRetainContext);
  // Unmounting disposes the native player, so a started player stays mounted off-screen
  // (and its feed row out of recycling) until it finishes or fails. Leaving the screen
  // disposes it, so the latch resets too; the feed drops its row pin on blur itself.
  const [playbackActive, setPlaybackActive] = useState(false);
  if (!focused && playbackActive) setPlaybackActive(false);
  const onPlaybackActivityChange = (active: boolean) => {
    setPlaybackActive(active);
    retainRow(active);
  };
  return (
    <View
      className="my-1 overflow-hidden rounded-xl border border-border bg-card"
      style={{ width: 280, maxWidth: "100%" }}
    >
      {focused && (visible || playbackActive) ? (
        <VisibleFilePreview
          key={filePreviewKey(props.source)}
          {...props}
          onPlaybackActivityChange={onPlaybackActivityChange}
        />
      ) : (
        <>
          <FileCardHeader {...props} />
          <View className="h-14" />
        </>
      )}
    </View>
  );
}
