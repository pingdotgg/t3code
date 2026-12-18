import { useEvent } from "expo";
import { useVideoPlayer, type VideoPlayer, type VideoPlayerStatus, VideoView } from "expo-video";
import { useIsFocused } from "@react-navigation/native";
import { T, useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { Platform, Pressable, View } from "react-native";

import { AppActivityIndicator } from "./ui/AppActivityIndicator";
import { AppText } from "./ui/AppText";
import { SymbolView } from "./ui/AppSymbol";
import { VideoThumbnailImage } from "./VideoThumbnailImage";
import { isPlayableAssetUrlFresh } from "../state/assets";
import { useMediaActions } from "../state/mediaActions";
import { fitVideoFrame } from "../lib/videoFrameFit";
import { loadVideoThumbnail } from "../lib/videoThumbnails";
import { type MediaActionsSource } from "../lib/mediaActionsSource";
import { useMediaVideoPlayback } from "../lib/useMediaVideoPlayback";
import { useStableCallback } from "../lib/useStableCallback";
import { MediaActionsMenu } from "./MediaActionsMenu";
import { createAudioPlaybackSession, getAudioSessionEpoch } from "../lib/audioSession";

async function startCachedVideo(
  player: VideoPlayer,
  uri: string,
  signal: AbortSignal,
  play: () => Promise<unknown> | undefined,
) {
  const startup = Promise.withResolvers<VideoPlayerStatus>();
  const subscription = player.addListener("statusChange", ({ status }) => {
    if (status === "readyToPlay" || status === "error") startup.resolve(status);
  });
  const cancel = () => {
    subscription.remove();
    startup.resolve("idle");
  };
  signal.addEventListener("abort", cancel);
  try {
    // Expo can accept a source before the first request fails. Start playback as
    // soon as it accepts, but keep watching only until the first ready or error.
    const status = await Promise.race([
      startup.promise,
      player.replaceAsync({ uri, contentType: "progressive" }).then(
        () => (signal.aborted ? "idle" : player.status),
        () => "error" as const,
      ),
    ]);
    if (signal.aborted || status === "error") return false;
    await play();
    return status === "readyToPlay" || (await startup.promise) === "readyToPlay";
  } finally {
    signal.removeEventListener("abort", cancel);
    subscription.remove();
  }
}

function LoadedMediaVideo(props: {
  readonly uri: string | null;
  readonly uriExpiresAt?: number | undefined;
  readonly resolvePlaybackUri?: () => Promise<string | null>;
  readonly onShowPoster: (show: boolean) => void;
  readonly playRequested: boolean;
  readonly paused: boolean;
  readonly visible: boolean;
  readonly onPlaybackStart?: () => void;
}) {
  const gt = useGT();
  const [attempt, setAttempt] = useState(0);
  // Expo's Android player also reports completed playback as idle.
  const [loadState, setLoadState] = useState<"pending" | "complete" | "error">("pending");
  const player = useVideoPlayer(null, (player) => {
    player.staysActiveInBackground = false;
    player.preservesPitch = true;
    player.bufferOptions = { preferredForwardBufferDuration: 5 };
  });
  const onAcquire = useRef<(() => void) | null>(null);
  const onRequestedChange = useStableCallback((requested: boolean) => {
    if (requested) onAcquire.current?.();
  });
  const playback = createAudioPlaybackSession(player, true, onRequestedChange);
  const { active, fullscreen, createPlayRequest, onFullscreenEnter, onFullscreenExit } =
    useMediaVideoPlayback(player, props, playback);
  const previousPlaybackRequested = useRef(false);
  const pauseGeneration = useRef(0);
  const onPlaybackStart = useEffectEvent(() => props.onPlaybackStart?.());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to native video player events to keep the shared audio session in step
  useEffect(() => {
    const subscription = player.addListener("playingChange", ({ isPlaying }) => {
      if (isPlaying && !active.current && !fullscreen.current) playback.pause();
      else playback.playingChanged(isPlaying);
    });
    const requested = player.addListener("playbackRequestedChange", ({ isPlaybackRequested }) => {
      const wasPlaybackRequested = previousPlaybackRequested.current;
      previousPlaybackRequested.current = isPlaybackRequested;
      if (!isPlaybackRequested) {
        if (playback.requested) {
          if (player.status !== "error") pauseGeneration.current += 1;
          playback.pause();
        }
      } else if (!active.current && !fullscreen.current) playback.pause();
      else {
        if (!wasPlaybackRequested) onPlaybackStart();
        playback.playingChanged(true);
      }
    });
    const ended = player.addListener("playToEnd", () => playback.pause());
    const failed = player.addListener("statusChange", ({ status }) => {
      if (status === "error") playback.pause();
    });
    return () => {
      subscription.remove();
      requested.remove();
      ended.remove();
      failed.remove();
      playback.pause();
      previousPlaybackRequested.current = false;
    };
  }, [active, fullscreen, player, playback]);
  const { status } = useEvent(player, "statusChange", { status: player.status });
  const failed = loadState === "error" || (loadState === "complete" && status === "error");
  const resolveFreshPlaybackUri = useEffectEvent(
    () => props.resolvePlaybackUri?.() ?? Promise.resolve(null),
  );
  const loadSource = useEffectEvent(async (signal: AbortSignal) => {
    const expectedEpoch = { current: getAudioSessionEpoch() };
    onAcquire.current = () => {
      expectedEpoch.current = getAudioSessionEpoch();
    };
    const pausesAtRequest = pauseGeneration.current;
    const playIfUninterrupted = createPlayRequest();
    const play = () =>
      props.playRequested &&
      getAudioSessionEpoch() === expectedEpoch.current &&
      pauseGeneration.current === pausesAtRequest
        ? playIfUninterrupted()
        : undefined;
    props.onShowPoster(true);
    const { uri, uriExpiresAt } = props;
    const cachedUri =
      uriExpiresAt === undefined || isPlayableAssetUrlFresh(uriExpiresAt) ? uri : null;
    playback.pause();
    previousPlaybackRequested.current = false;
    let nextUri = cachedUri;
    if (props.resolvePlaybackUri) {
      if (attempt === 0 && cachedUri !== null) {
        const started = await startCachedVideo(player, cachedUri, signal, play);
        if (started || signal.aborted) return;
      }
      nextUri = await resolveFreshPlaybackUri();
    }
    if (signal.aborted) return;
    if (nextUri === null) throw new Error("Video unavailable");
    await player.replaceAsync({ uri: nextUri, contentType: "progressive" });
    if (!signal.aborted) await play();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the video source into the native player and aborts the load on cleanup
  useEffect(() => {
    const controller = new AbortController();
    // oxlint-disable-next-line react/set-state-in-effect -- Starting a native media load publishes pending before its async result.
    setLoadState("pending");
    // A renewed signature is used on Retry, not as a reason to reset the native player.
    void loadSource(controller.signal).then(
      () => {
        if (!controller.signal.aborted) setLoadState("complete");
      },
      () => {
        if (!controller.signal.aborted) setLoadState("error");
      },
    );
    return () => {
      controller.abort();
      onAcquire.current = null;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A play request or Retry (attempt) reloads the source into the same player.
  }, [player, props.playRequested, attempt]);

  return (
    <View collapsable={false} style={{ flex: 1 }}>
      <VideoView
        player={player}
        style={{ width: "100%", height: "100%" }}
        surfaceType="textureView"
        nativeControls
        contentFit="contain"
        fullscreenOptions={{ enable: true }}
        onFirstFrameRender={() => props.onShowPoster(false)}
        onFullscreenEnter={onFullscreenEnter}
        onFullscreenExit={onFullscreenExit}
        allowsPictureInPicture={false}
      />
      {failed ? (
        <View className="absolute inset-0 items-center justify-center gap-2 bg-black px-4">
          <AppText className="text-center text-sm text-white/80">
            <T>Video unavailable</T>
          </AppText>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Retry video`}
            onPress={() => setAttempt((value) => value + 1)}
            className="min-h-11 justify-center px-4"
          >
            <AppText className="text-sm text-white">
              <T>Retry</T>
            </AppText>
          </Pressable>
        </View>
      ) : loadState === "pending" || status === "loading" ? (
        <View pointerEvents="none" className="absolute inset-0 items-center justify-center">
          <AppActivityIndicator color="#ffffff" accessibilityLabel={gt`Loading video`} />
        </View>
      ) : null}
    </View>
  );
}

interface MediaVideoPlayerProps {
  readonly uri: string | null;
  readonly uriExpiresAt?: number | undefined;
  readonly resolvePlaybackUri?: () => Promise<string | null>;
  readonly name: string;
  readonly thumbnailKey: string;
  readonly thumbnailVisible?: boolean;
  readonly visible?: boolean;
  readonly unavailable?: boolean;
  readonly unavailableDetail?: string | undefined;
  readonly expanded?: boolean;
  /** Fill the parent and size the frame to the video's shape instead of a fixed 16:9 slot. */
  readonly fitToVideo?: boolean;
  readonly autoPlay?: boolean;
  readonly paused?: boolean;
  readonly onPlaybackStart?: () => void;
  readonly actionsSource?: MediaActionsSource;
  readonly hideMoreActions?: boolean;
  readonly borderRadius?: number;
}

function VideoActionBar(props: {
  readonly media: ReturnType<typeof useMediaActions>;
  readonly hideMoreActions?: boolean;
  readonly align?: "start" | "end";
  readonly maxWidth?: number;
}) {
  const gt = useGT();
  const { media } = props;
  const saveToLibrary = media.actions.find(({ id }) => id === "save-to-library");
  const shareAction = media.actions.find(({ id }) => id === "save");
  const hasMoreActions =
    !props.hideMoreActions &&
    media.actions.some(({ id }) => id !== "save-to-library" && id !== "save");
  if (!saveToLibrary && !shareAction && !hasMoreActions) return null;

  const savedAccessibilityLabel =
    Platform.OS === "ios"
      ? gt`Saved to Photos`
      : gt({ context: "confirmation after saving media" })`Saved`;

  return (
    <View
      className={
        props.align === "end"
          ? "mt-1 flex-row items-center justify-end"
          : "mt-1 flex-row items-center justify-start"
      }
      style={{ width: "100%", maxWidth: props.maxWidth ?? 480 }}
    >
      {saveToLibrary ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={media.saved ? savedAccessibilityLabel : saveToLibrary.title}
          accessibilityState={{
            disabled: Boolean(saveToLibrary.disabled),
            busy: media.saving,
          }}
          disabled={saveToLibrary.disabled}
          onPress={saveToLibrary.run}
          className="mr-1 min-h-[44px] justify-center active:opacity-70 android:min-h-[48px]"
        >
          <View className="flex-row items-center gap-1.5 rounded-full border border-border-subtle bg-secondary px-3 py-1.5">
            {media.saving ? (
              <AppActivityIndicator size="small" colorClassName="accent-secondary-foreground" />
            ) : (
              <SymbolView
                name={media.saved ? "checkmark" : "tray.and.arrow.down"}
                size={14}
                tintColorClassName={
                  saveToLibrary.disabled ? "accent-foreground-muted" : "accent-secondary-foreground"
                }
              />
            )}
            <AppText
              numberOfLines={1}
              className={
                saveToLibrary.disabled
                  ? "font-t3-medium text-xs text-foreground-muted"
                  : "font-t3-medium text-xs text-secondary-foreground"
              }
            >
              {media.saving
                ? gt`Saving…`
                : media.saved
                  ? gt({ context: "confirmation after saving media" })`Saved`
                  : gt({ context: "verb, saves video to device library" })`Save`}
            </AppText>
          </View>
        </Pressable>
      ) : shareAction ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={shareAction.title}
          accessibilityState={{
            disabled: Boolean(shareAction.disabled),
            busy: media.sharing,
          }}
          disabled={shareAction.disabled}
          onPress={shareAction.run}
          className="mr-1 min-h-[44px] justify-center active:opacity-70 android:min-h-[48px]"
        >
          <View className="flex-row items-center gap-1.5 rounded-full border border-border-subtle bg-secondary px-3 py-1.5">
            {media.sharing ? (
              <AppActivityIndicator size="small" colorClassName="accent-secondary-foreground" />
            ) : (
              <SymbolView
                name="square.and.arrow.up"
                size={14}
                tintColorClassName={
                  shareAction.disabled ? "accent-foreground-muted" : "accent-secondary-foreground"
                }
              />
            )}
            <AppText
              numberOfLines={1}
              className={
                shareAction.disabled
                  ? "font-t3-medium text-xs text-foreground-muted"
                  : "font-t3-medium text-xs text-secondary-foreground"
              }
            >
              {shareAction.title}
            </AppText>
          </View>
        </Pressable>
      ) : null}
      {saveToLibrary && shareAction ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={shareAction.title}
          accessibilityState={{
            disabled: Boolean(shareAction.disabled),
            busy: media.sharing,
          }}
          disabled={shareAction.disabled}
          onPress={shareAction.run}
          className="size-[44px] items-center justify-center active:opacity-60 android:size-[48px]"
        >
          {media.sharing ? (
            <AppActivityIndicator size="small" colorClassName="accent-foreground-muted" />
          ) : (
            <SymbolView
              name="square.and.arrow.up"
              size={16}
              tintColorClassName={
                shareAction.disabled ? "accent-icon-subtle" : "accent-foreground-muted"
              }
            />
          )}
        </Pressable>
      ) : null}
      {hasMoreActions ? (
        <MediaActionsMenu media={media} openOnLongPress={false}>
          <View
            accessible
            accessibilityRole="button"
            accessibilityLabel={gt`Media actions`}
            className="size-[44px] items-center justify-center active:opacity-60 android:size-[48px]"
          >
            <SymbolView name="ellipsis" size={16} tintColorClassName="accent-foreground-muted" />
          </View>
        </MediaActionsMenu>
      ) : null}
    </View>
  );
}

function MediaVideoPlayerContent(props: MediaVideoPlayerProps) {
  const gt = useGT();
  const mediaActions = useMediaActions(props.actionsSource);
  const isFocused = useIsFocused();
  const [playbackUri, setPlaybackUri] = useState<string | null>(props.expanded ? props.uri : null);
  const [showPoster, setShowPoster] = useState(true);
  // Keep an opened player mounted while signing or reconnecting temporarily has no usable URL.
  if (playbackUri === null && props.expanded && props.uri !== null) setPlaybackUri(props.uri);
  const unavailableText = props.unavailableDetail
    ? gt`Video unavailable. ${{ detail: props.unavailableDetail }}`
    : gt`Video unavailable`;
  const [videoSize, setVideoSize] = useState<{ width: number; height: number } | null>(null);
  const [bounds, setBounds] = useState<{ width: number; height: number } | null>(null);
  const sizeSource = props.fitToVideo && isFocused && videoSize === null ? props.uri : null;
  // Queue before the poster so early Play cannot cancel the extraction that supplies frame dimensions.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads native thumbnail dimensions independently of the poster's lifetime
  useLayoutEffect(() => {
    if (sizeSource === null) return;
    // Thumbnails are oriented like the displayed frame, unlike VideoTrack.size.
    const controller = new AbortController();
    void loadVideoThumbnail(
      props.thumbnailKey,
      async () => ({ uri: sizeSource, dispose: () => undefined }),
      controller.signal,
    ).then((thumbnail) => {
      if (thumbnail && !controller.signal.aborted) {
        setVideoSize({ width: thumbnail.width, height: thumbnail.height });
      }
    });
    return () => controller.abort();
  }, [props.thumbnailKey, sizeSource]);
  const fittedFrame =
    props.fitToVideo && videoSize && bounds ? fitVideoFrame(videoSize, bounds, 480) : null;

  const frame = (
    <View
      collapsable={false}
      className="overflow-hidden rounded-[10px] bg-black"
      style={[
        props.expanded
          ? { flex: 1 }
          : (fittedFrame ?? { width: "100%", maxWidth: 480, aspectRatio: 16 / 9 }),
        props.borderRadius === undefined ? null : { borderRadius: props.borderRadius },
      ]}
    >
      {showPoster && !props.unavailable ? (
        <View pointerEvents="none" className="absolute inset-0">
          <VideoThumbnailImage
            cacheKey={props.thumbnailKey}
            source={
              props.thumbnailVisible === false || props.expanded ? null : (playbackUri ?? props.uri)
            }
            contentFit="contain"
          />
        </View>
      ) : null}
      {playbackUri ? (
        <LoadedMediaVideo
          uri={props.uri}
          uriExpiresAt={props.uriExpiresAt}
          onShowPoster={setShowPoster}
          resolvePlaybackUri={props.resolvePlaybackUri}
          playRequested={!props.expanded || props.autoPlay === true}
          paused={(props.paused ?? false) || mediaActions.sharing}
          visible={props.visible ?? true}
          onPlaybackStart={props.onPlaybackStart}
        />
      ) : (
        <MediaActionsMenu media={mediaActions} inModal={props.expanded} style={{ flex: 1 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              props.unavailable
                ? `${props.name}. ${unavailableText}`
                : gt`Play ${{ name: props.name }}`
            }
            accessibilityHint={
              mediaActions.actions.length > 0 ? gt`Touch and hold for media actions` : undefined
            }
            accessibilityState={{ disabled: props.uri === null || props.unavailable === true }}
            // Stays pressable so the long-press menu still opens on a failed or unsigned tile.
            onPress={() => {
              if (props.uri !== null && !props.unavailable) {
                props.onPlaybackStart?.();
                setPlaybackUri(props.uri);
              }
            }}
            className="flex-1 items-center justify-center px-4"
          >
            {props.unavailable ? (
              <AppText className="text-center text-sm text-white/80">{unavailableText}</AppText>
            ) : props.uri === null ? (
              <AppActivityIndicator color="#ffffff" accessibilityLabel={gt`Loading video`} />
            ) : (
              <View className="size-12 items-center justify-center rounded-full bg-black/60">
                <SymbolView name="play" size={28} tintColor="#ffffff" type="monochrome" />
              </View>
            )}
            {props.uri !== null && !props.unavailable ? (
              <AppText
                className="absolute right-2 bottom-2 max-w-[75%] rounded bg-black/60 px-2 py-1 text-right text-xs text-white"
                numberOfLines={1}
              >
                {props.name}
              </AppText>
            ) : null}
          </Pressable>
        </MediaActionsMenu>
      )}
    </View>
  );
  const showActionBar = !props.expanded && mediaActions.actions.length > 0;
  const actionBar = showActionBar ? (
    <VideoActionBar
      media={mediaActions}
      hideMoreActions={props.hideMoreActions}
      align={props.fitToVideo ? "end" : "start"}
    />
  ) : null;
  if (!props.fitToVideo) {
    return actionBar ? (
      <View style={{ width: "100%", maxWidth: 480 }}>
        {frame}
        {actionBar}
      </View>
    ) : (
      frame
    );
  }
  return (
    <View className="flex-1 items-center justify-center self-stretch">
      <View
        className="w-full flex-1 items-center justify-center"
        onLayout={(event) => {
          const { width, height } = event.nativeEvent.layout;
          setBounds({ width, height });
        }}
      >
        {frame}
      </View>
      {actionBar}
    </View>
  );
}

export function MediaVideoPlayer(props: MediaVideoPlayerProps) {
  return <MediaVideoPlayerContent key={props.thumbnailKey} {...props} />;
}
