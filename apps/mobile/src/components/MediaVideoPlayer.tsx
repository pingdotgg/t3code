import { loneVideoFrame } from "@t3tools/client-runtime/lone-video-frame";
import { useEvent } from "expo";
import { type VideoPlayer, useVideoPlayer, VideoView } from "expo-video";
import { useIsFocused } from "@react-navigation/native";
import { T, useGT } from "gt-react-native";
import {
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Platform, Pressable, StyleSheet, View } from "react-native";

import { AppActivityIndicator } from "./ui/AppActivityIndicator";
import { AppText } from "./ui/AppText";
import { SymbolView } from "./ui/AppSymbol";
import { VideoThumbnailImage } from "./VideoThumbnailImage";
import { useMediaActions } from "../state/mediaActions";
import { cn } from "../lib/cn";
import { fitVideoFrame } from "../lib/videoFrameFit";
import { cachedVideoThumbnail, loadVideoThumbnail } from "../lib/videoThumbnails";
import { mediaOriginalUrl, type MediaActionsSource } from "../lib/mediaActionsSource";
import { tryOpenWebLink } from "../lib/openExternalUrl";
import { useMediaVideoPlayback } from "../lib/useMediaVideoPlayback";
import { MediaActionsMenu } from "./MediaActionsMenu";
import { createAudioPlaybackSession } from "../lib/audioSession";

const LONE_VIDEO_MAX_HEIGHT = 360;
const PLAY_BUTTON_SIZE = 48;
/** Room for the name under the play button. */
const NAMED_VIDEO_MIN_HEIGHT = 112;

export type VideoPlayerRef = (player: VideoPlayer | null) => void;

function LoadedMediaVideo(props: {
  readonly playerRef: VideoPlayerRef;
  readonly uri: string;
  readonly resolvePlaybackUri?: () => Promise<string | null>;
  readonly originalUrl: () => string | undefined;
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
  const playback = createAudioPlaybackSession(player, true);
  const { active, fullscreen, createPlayRequest, onFullscreenEnter, onFullscreenExit } =
    useMediaVideoPlayback(player, props, playback);
  const previousPlaybackRequested = useRef(false);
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
        if (playback.requested) playback.pause();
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
  const ready =
    loadState === "complete" &&
    (status === "readyToPlay" ||
      (Platform.OS === "android" && status === "idle" && player.duration > 0));
  useImperativeHandle(ready ? props.playerRef : null, () => player, [player]);
  const loadSource = useEffectEvent(async (signal: AbortSignal) => {
    const playIfUninterrupted = createPlayRequest();
    const uri = props.resolvePlaybackUri ? await props.resolvePlaybackUri() : props.uri;
    if (signal.aborted) return;
    if (uri === null) throw new Error("Video unavailable");
    playback.pause();
    previousPlaybackRequested.current = false;
    await player.replaceAsync({ uri, contentType: "progressive" });
    if (!signal.aborted && props.playRequested) await playIfUninterrupted();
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
    return () => controller.abort();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A play request or Retry (attempt) reloads the source into the same player.
  }, [player, props.playRequested, attempt]);

  const failed = loadState === "error" || (loadState === "complete" && status === "error");
  const originalUrl = failed ? props.originalUrl() : undefined;

  return (
    <View collapsable={false} style={{ flex: 1 }}>
      <VideoView
        player={player}
        style={{ width: "100%", height: "100%" }}
        surfaceType="textureView"
        nativeControls
        contentFit="contain"
        fullscreenOptions={{ enable: true }}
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
          {originalUrl ? (
            <Pressable
              accessibilityRole="link"
              onPress={() => void tryOpenWebLink(originalUrl, "markdown-link")}
              className="min-h-11 justify-center px-4"
            >
              <AppText className="text-sm text-white">{gt`Open original`}</AppText>
            </Pressable>
          ) : null}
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
  readonly playerRef?: VideoPlayerRef;
  readonly uri: string | null;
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
  /** Where a failed player sends the user; defaults to the web address in `actionsSource`. */
  readonly originalUrl?: string | undefined;
  readonly hideMoreActions?: boolean;
  readonly borderRadius?: number;
  /** A message's only video: the frame takes the video's own shape, up to this width. */
  readonly loneMaxWidth?: number;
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
  // Keep an opened player mounted while signing or reconnecting temporarily has no usable URL.
  if (playbackUri === null && props.expanded && props.uri !== null) setPlaybackUri(props.uri);
  const unavailableText = props.unavailableDetail
    ? gt`Video unavailable. ${{ detail: props.unavailableDetail }}`
    : gt`Video unavailable`;
  // Read only by a failed player, so a video that plays never parses its address again.
  const originalUrl = () => props.originalUrl ?? mediaOriginalUrl(props.actionsSource);
  const openOriginal = props.unavailable ? originalUrl() : undefined;
  const lone = props.loneMaxWidth !== undefined;
  const [videoSize, setVideoSize] = useState<{ width: number; height: number } | null>(() => {
    const thumbnail = lone ? cachedVideoThumbnail(props.thumbnailKey) : null;
    return thumbnail && { width: thumbnail.width, height: thumbnail.height };
  });
  const [bounds, setBounds] = useState<{ width: number; height: number } | null>(null);
  const wantsSize = props.fitToVideo || (lone && props.thumbnailVisible !== false);
  const sizeSource = wantsSize && isFocused && videoSize === null ? props.uri : null;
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
  const loneFrame =
    props.loneMaxWidth !== undefined && videoSize
      ? loneVideoFrame(videoSize, {
          maxWidth: props.loneMaxWidth,
          maxHeight: LONE_VIDEO_MAX_HEIGHT,
          minSide: PLAY_BUTTON_SIZE,
        })
      : null;

  const frame = (
    <View
      collapsable={false}
      className={cn("overflow-hidden rounded-[10px]", (!loneFrame || playbackUri) && "bg-black")}
      style={[
        props.expanded
          ? { flex: 1 }
          : loneFrame
            ? { width: loneFrame.width, height: loneFrame.height }
            : (fittedFrame ?? { width: "100%", maxWidth: 480, aspectRatio: 16 / 9 }),
        props.borderRadius === undefined ? null : { borderRadius: props.borderRadius },
      ]}
    >
      {playbackUri ? (
        <LoadedMediaVideo
          playerRef={props.playerRef ?? mediaActions.setVideoPlayer}
          uri={props.uri ?? playbackUri}
          resolvePlaybackUri={props.resolvePlaybackUri}
          originalUrl={originalUrl}
          playRequested={!props.expanded || props.autoPlay === true}
          paused={(props.paused ?? false) || mediaActions.sharing}
          visible={props.visible ?? true}
          onPlaybackStart={props.onPlaybackStart}
        />
      ) : (
        <MediaActionsMenu media={mediaActions} inModal={props.expanded} style={{ flex: 1 }}>
          <Pressable
            accessibilityRole={openOriginal ? "link" : "button"}
            accessibilityLabel={
              props.unavailable
                ? [`${props.name}. ${unavailableText}`, openOriginal && gt`Open original`]
                    .filter(Boolean)
                    .join(". ")
                : gt`Play ${{ name: props.name }}`
            }
            accessibilityHint={
              mediaActions.actions.length > 0 ? gt`Touch and hold for media actions` : undefined
            }
            accessibilityState={{
              disabled: !openOriginal && (props.uri === null || props.unavailable === true),
            }}
            // Stays pressable so the long-press menu still opens on a failed or unsigned tile.
            onPress={() => {
              if (openOriginal) void tryOpenWebLink(openOriginal, "markdown-link");
              else if (props.uri !== null && !props.unavailable) {
                props.onPlaybackStart?.();
                setPlaybackUri(props.uri);
              }
            }}
            className="flex-1 items-center justify-center px-4"
          >
            {!props.unavailable ? (
              <View className="absolute" style={loneFrame?.picture ?? StyleSheet.absoluteFill}>
                <VideoThumbnailImage
                  cacheKey={props.thumbnailKey}
                  source={props.thumbnailVisible === false ? null : props.uri}
                  contentFit="contain"
                />
              </View>
            ) : null}
            {props.unavailable ? (
              <>
                <AppText className="text-center text-sm text-white/80">{unavailableText}</AppText>
                {openOriginal ? (
                  <AppText className="mt-3 text-center text-sm text-white">
                    {gt`Open original`}
                  </AppText>
                ) : null}
              </>
            ) : props.uri === null ? (
              <AppActivityIndicator color="#ffffff" accessibilityLabel={gt`Loading video`} />
            ) : (
              <View className="size-12 items-center justify-center rounded-full bg-black/60">
                <SymbolView name="play" size={28} tintColor="#ffffff" type="monochrome" />
              </View>
            )}
            {props.uri !== null &&
            !props.unavailable &&
            (!loneFrame || loneFrame.height >= NAMED_VIDEO_MIN_HEIGHT) ? (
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
      {lone ? (
        <View
          pointerEvents="none"
          className="absolute inset-0 border border-border"
          style={{ borderRadius: props.borderRadius }}
        />
      ) : null}
    </View>
  );
  const showActionBar = !props.expanded && mediaActions.actions.length > 0;
  const actionBar = showActionBar ? (
    <VideoActionBar
      media={mediaActions}
      hideMoreActions={props.hideMoreActions}
      align={props.fitToVideo || lone ? "end" : "start"}
    />
  ) : null;
  if (!props.fitToVideo) {
    return actionBar || lone ? (
      <View className={lone ? "items-end" : undefined} style={{ width: "100%", maxWidth: 480 }}>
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
