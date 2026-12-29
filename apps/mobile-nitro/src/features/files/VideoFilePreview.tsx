import { loneVideoFrame } from "@t3tools/client-runtime/lone-video-frame";
import type { VideoPlayerView as NativeVideoPlayerView } from "app-t3uikit";
import { msg } from "gt-i18n";
import {
  type ComponentProps,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { useRoute } from "nitro-ui-navigation";
import { Image, Text, View } from "nitro-ui-renderer";
import { ImageLoader } from "nitro-ui-renderer/hybrids";

import { useMessages } from "../../i18n/messages.ts";
import { useUnloadedAssetUrl } from "../../state/assets.ts";
import type { DetailRoutes } from "../../routes.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useFloatingBottom } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { mediaLibraryKind, videoPoster } from "../../ui/uikit.ts";
import { VideoPlayerView } from "../../ui/VideoPlayerView.tsx";
import {
  inferMediaMimeType,
  MediaMenu,
  openElsewhereHint,
  saveMediaUrlToLibrary,
  shareMediaUrl,
  type UrlMediaInfo,
} from "./FilePreviews.tsx";

const SAVED_STATE_MS = 2_000;
// Enough for a full-width inline frame at 3x.
const POSTER_EDGE = 960;
const LONE_VIDEO_MAX_HEIGHT = 360;
const PLAY_BUTTON_SIZE = 48;
/** Room for the name under the play button. */
const NAMED_VIDEO_MIN_HEIGHT = 112;
const ON_MEDIA = "#ffffff";
const MEDIA_SCRIM = "rgba(0, 0, 0, 0.6)";

// One loader per video, so a row that scrolls back in keeps its decoded poster.
const posterLoaders = new Map<string, ImageLoader>();
function posterLoader(url: string): ImageLoader {
  const cached = posterLoaders.get(url);
  if (cached !== undefined) return cached;
  if (posterLoaders.size >= 20) posterLoaders.delete(posterLoaders.keys().next().value!);
  const loader = new ImageLoader(() => videoPoster(url, POSTER_EDGE), { allowCaching: true });
  posterLoaders.set(url, loader);
  return loader;
}

/**
 * apps/mobile's MediaVideoPlayer before playback: the first frame, a play button and the name.
 * Nothing streams until it is tapped, so a feed of videos costs one frame each.
 */
function VideoPoster(props: {
  readonly url: string;
  readonly name: string | undefined;
  /** The picture's size when the frame is larger than it. */
  readonly picture: { readonly width: number; readonly height: number } | undefined;
  readonly onSize: (width: number, height: number) => void;
  readonly onPlay: () => void;
}) {
  const { url, onSize } = props;
  useEffect(() => {
    let live = true;
    posterLoader(url)
      .loadImage()
      .then(
        (frame) => {
          if (live && frame.width > 0 && frame.height > 0) onSize(frame.width, frame.height);
        },
        () => undefined,
      );
    return () => {
      live = false;
    };
  }, [onSize, url]);
  return (
    <Pressable
      onPress={props.onPlay}
      layout={{ flex: 1, alignItems: "center", justifyContent: "center" }}
    >
      <Image
        image={posterLoader(url)}
        resizeMode="contain"
        layout={
          props.picture === undefined
            ? { position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }
            : { position: "absolute", ...props.picture }
        }
      />
      <View
        isUserInteractionEnabled={false}
        layout={{
          width: PLAY_BUTTON_SIZE,
          height: PLAY_BUTTON_SIZE,
          alignItems: "center",
          justifyContent: "center",
        }}
        style={{ background: MEDIA_SCRIM, cornerRadius: 24 }}
      >
        <Icon name="play.fill" size={22} color={ON_MEDIA} />
      </View>
      {props.name ? (
        <View
          isUserInteractionEnabled={false}
          layout={{
            position: "absolute",
            right: 8,
            bottom: 8,
            maxWidth: "75%",
            paddingLeft: 8,
            paddingRight: 8,
            paddingTop: 4,
            paddingBottom: 4,
          }}
          style={{ background: MEDIA_SCRIM, cornerRadius: 4 }}
        >
          <Text fontSize={12} color={ON_MEDIA} numberOfLines={1} iosRenderer="label">
            {props.name}
          </Text>
        </View>
      ) : null}
    </Pressable>
  );
}

function VideoActionBar(props: {
  readonly url: string;
  readonly media: UrlMediaInfo;
  readonly dark?: boolean;
  /** The long-press menu is sharing this video. */
  readonly sharing?: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const [ownBusy, setBusy] = useState<"save" | "share" | null>(null);
  const busy = ownBusy ?? (props.sharing ? "share" : null);
  const [saved, setSaved] = useState(false);
  const mountedRef = useRef(true);
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(
    () => () => {
      mountedRef.current = false;
      clearTimeout(savedTimerRef.current);
    },
    [],
  );

  const mimeType = inferMediaMimeType(props.media.name, props.url, props.media.mimeType);
  const canSaveToLibrary = mimeType !== null && mediaLibraryKind(mimeType) !== null;
  const background = props.dark ? "rgba(255, 255, 255, 0.16)" : theme.secondaryButton;
  const foreground = props.dark ? "#ffffff" : theme.secondaryButtonForeground;
  const disabledForeground = props.dark ? "rgba(255, 255, 255, 0.5)" : theme.muted;

  const handleSave = () => {
    if (busy !== null) return;
    clearTimeout(savedTimerRef.current);
    setSaved(false);
    setBusy("save");
    void saveMediaUrlToLibrary(props.url, props.media, m).then((ok) => {
      if (!mountedRef.current) return;
      setBusy(null);
      if (ok) {
        setSaved(true);
        savedTimerRef.current = setTimeout(() => {
          if (mountedRef.current) setSaved(false);
        }, SAVED_STATE_MS);
      }
    });
  };

  const handleShare = () => {
    if (busy !== null) return;
    setBusy("share");
    void shareMediaUrl(props.url, props.media, m).finally(() => {
      if (mountedRef.current) setBusy(null);
    });
  };

  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: props.dark ? "flex-end" : "flex-start",
        gap: props.dark ? 8 : 2,
      }}
    >
      {canSaveToLibrary ? (
        <Pressable
          onPress={handleSave}
          layout={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            gap: 6,
            minHeight: props.dark ? 44 : 34,
            paddingLeft: props.dark ? 16 : 12,
            paddingRight: props.dark ? 16 : 12,
          }}
          style={{ background, cornerRadius: 999 }}
        >
          {busy === "save" ? (
            <ActivityIndicator />
          ) : (
            <Icon
              name={saved ? "checkmark" : "tray.and.arrow.down"}
              size={props.dark ? 16 : 14}
              color={busy !== null ? disabledForeground : foreground}
            />
          )}
          <Text
            fontSize={props.dark ? 14 : 13}
            fontWeight="medium"
            color={busy !== null ? disabledForeground : foreground}
            numberOfLines={1}
            iosRenderer="label"
          >
            {busy === "save"
              ? m(msg("Saving…"))
              : saved
                ? m(msg({ context: "confirmation after saving media" })`Saved`)
                : m(msg({ context: "verb, saves video to device library" })`Save`)}
          </Text>
        </Pressable>
      ) : (
        <Pressable
          onPress={handleShare}
          layout={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            gap: 6,
            minHeight: props.dark ? 44 : 34,
            paddingLeft: props.dark ? 16 : 12,
            paddingRight: props.dark ? 16 : 12,
          }}
          style={{ background, cornerRadius: 999 }}
        >
          {busy === "share" ? (
            <ActivityIndicator />
          ) : (
            <Icon
              name="square.and.arrow.up"
              size={props.dark ? 16 : 14}
              color={busy !== null ? disabledForeground : foreground}
            />
          )}
          <Text
            fontSize={props.dark ? 14 : 13}
            fontWeight="medium"
            color={busy !== null ? disabledForeground : foreground}
            numberOfLines={1}
            iosRenderer="label"
          >
            {busy === "share" ? m(msg("Opening share sheet…")) : m(msg("Save or share"))}
          </Text>
        </Pressable>
      )}
      {canSaveToLibrary ? (
        <Pressable
          onPress={handleShare}
          accessibilityTitle={m(msg("Save or share video"))}
          layout={{
            width: 44,
            height: 44,
            alignItems: "center",
            justifyContent: "center",
          }}
          style={
            props.dark
              ? { background: busy === "share" ? theme.screen : background, cornerRadius: 22 }
              : undefined
          }
        >
          {busy === "share" ? (
            <ActivityIndicator />
          ) : (
            <Icon
              name="square.and.arrow.up"
              size={16}
              color={busy !== null ? disabledForeground : props.dark ? foreground : theme.muted}
            />
          )}
        </Pressable>
      ) : null}
    </View>
  );
}

function MaybeMediaMenu(props: {
  readonly player: NativeVideoPlayerView | null;
  readonly fill?: boolean;
  readonly url: string;
  readonly media: UrlMediaInfo | undefined;
  readonly videoShare: ComponentProps<typeof MediaMenu>["videoShare"];
  readonly children: ReactNode;
}) {
  return props.media === undefined ? (
    props.children
  ) : (
    <MediaMenu
      url={props.url}
      media={props.media}
      fill={props.fill ?? false}
      player={props.player}
      videoShare={props.videoShare}
    >
      {props.children}
    </MediaMenu>
  );
}

export function VideoPreviewScreen() {
  const { url, name, mimeType } = useRoute().params as DetailRoutes["VideoPreview"];
  const { top } = useSafeArea("top");
  const theme = useTheme();
  return (
    <View layout={{ flex: 1, paddingTop: top }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: name }} />
      <VideoFilePreview url={url} media={{ name, mimeType }} autoplay />
    </View>
  );
}

interface VideoFilePreviewProps {
  readonly playerRef?: (player: NativeVideoPlayerView | null) => void;
  readonly url: string | null;
  readonly inline?: boolean;
  readonly autoplay?: boolean;
  readonly media?: UrlMediaInfo;
  /** The inline frame's corners; apps/mobile rounds a sent video like its other media. */
  readonly cornerRadius?: number;
  /** A message's only video: the frame takes the video's own shape, up to this width. */
  readonly loneMaxWidth?: number;
}

/** Native video player for workspace files, attachments, and inline markdown/forge videos. */
export function VideoFilePreview(props: VideoFilePreviewProps) {
  return props.inline ? <VideoFile {...props} /> : <OpenVideoFile {...props} />;
}

function OpenVideoFile(props: VideoFilePreviewProps) {
  const file = useUnloadedAssetUrl(props.url);
  return <VideoFile key={file.url} {...props} url={file.url} onLoaded={file.setLoaded} />;
}

function VideoFile(
  props: VideoFilePreviewProps & { readonly onLoaded?: (loaded: boolean) => void },
) {
  const theme = useTheme();
  const m = useMessages();
  const insets = useSafeArea("left", "right");
  const controlsBottom = useFloatingBottom(12);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const measured = useCallback((width: number, height: number) => {
    // The poster measures first; the player's size must not move a frame that is already placed.
    if (width > 0 && height > 0) setSize((current) => current ?? { width, height });
  }, []);
  const [player, setPlayer] = useState<NativeVideoPlayerView | null>(null);
  const [playing, setPlaying] = useState(props.autoplay ?? false);
  const [sharing, setSharing] = useState(false);
  const videoShare = { busy: sharing, onBusyChange: setSharing };
  const radius = props.cornerRadius ?? 12;

  if (props.url === null) {
    return (
      <View
        layout={
          props.inline
            ? { height: 210, alignItems: "center", justifyContent: "center" }
            : { flex: 1, alignItems: "center", justifyContent: "center" }
        }
        style={{ background: theme.subtle, cornerRadius: props.inline ? radius : 0 }}
      >
        <ActivityIndicator />
      </View>
    );
  }

  if (props.inline) {
    const aspect = size === null ? 16 / 9 : size.width / size.height;
    const lone =
      props.loneMaxWidth !== undefined && size !== null
        ? loneVideoFrame(size, {
            maxWidth: props.loneMaxWidth,
            maxHeight: LONE_VIDEO_MAX_HEIGHT,
            minSide: PLAY_BUTTON_SIZE,
          })
        : null;
    const height =
      lone?.height ?? Math.round(Math.max(160, Math.min(360, 320 / Math.max(aspect, 0.5))));
    return (
      // Long press keeps Save, Share and Open in Safari reachable when playback fails too.
      <MaybeMediaMenu url={props.url} media={props.media} player={player} videoShare={videoShare}>
        <View layout={{ width: "100%" }}>
          {error !== null ? (
            <View
              layout={{
                minHeight: 140,
                alignItems: "center",
                justifyContent: "center",
                gap: 10,
                padding: 16,
              }}
              style={{ background: theme.subtle, cornerRadius: radius }}
            >
              <Text fontSize={14} color={theme.muted} textAlign="center" numberOfLines={0}>
                {error}
              </Text>
              <Button
                label={m(msg("Try again"))}
                tone="secondary"
                compact
                onPress={() => {
                  setError(null);
                  setAttempt((value) => value + 1);
                }}
              />
            </View>
          ) : (
            <View
              layout={{
                width: lone?.width ?? "100%",
                height,
                alignSelf: "flex-end",
                overflow: "hidden",
              }}
              style={{
                background: lone !== null && !playing ? "transparent" : "#000000",
                cornerRadius: radius,
              }}
            >
              {playing ? (
                <VideoPlayerView
                  playerRef={setPlayer}
                  key={`${props.url}:${attempt}`}
                  url={props.url}
                  autoplay
                  showsControls
                  layout={{ flex: 1 }}
                  onReady={measured}
                  onError={(message) => setError(message || openElsewhereHint(m))}
                />
              ) : (
                <VideoPoster
                  url={props.url}
                  name={
                    lone !== null && lone.height < NAMED_VIDEO_MIN_HEIGHT
                      ? undefined
                      : props.media?.name
                  }
                  picture={lone?.picture}
                  onSize={measured}
                  onPlay={() => setPlaying(true)}
                />
              )}
            </View>
          )}
          {sharing ? (
            <View
              isUserInteractionEnabled={false}
              layout={{
                position: "absolute",
                top: 8,
                right: 8,
                width: 36,
                height: 36,
                alignItems: "center",
                justifyContent: "center",
              }}
              // The platform tints the spinner for the screen's background, not for a dark scrim.
              style={{ background: theme.screen, cornerRadius: 18 }}
            >
              <ActivityIndicator />
            </View>
          ) : null}
        </View>
      </MaybeMediaMenu>
    );
  }

  return (
    <View layout={{ flex: 1 }} style={{ background: error !== null ? theme.subtle : "#000000" }}>
      {error !== null ? (
        <View
          layout={{
            flex: 1,
            alignItems: "center",
            justifyContent: "center",
            gap: 12,
            paddingLeft: 24,
            paddingRight: 24,
          }}
        >
          <Text fontSize={14} color={theme.muted} textAlign="center" numberOfLines={0}>
            {error}
          </Text>
          <Button
            label={m(msg("Try again"))}
            tone="secondary"
            onPress={() => {
              setError(null);
              setAttempt((value) => value + 1);
            }}
          />
        </View>
      ) : (
        <MaybeMediaMenu
          url={props.url}
          media={props.media}
          player={player}
          videoShare={videoShare}
          fill
        >
          <VideoPlayerView
            playerRef={(view) => {
              setPlayer(view);
              props.playerRef?.(view);
            }}
            key={`${props.url}:${attempt}`}
            url={props.url}
            autoplay={props.autoplay ?? false}
            showsControls
            layout={{ flex: 1 }}
            onReady={() => props.onLoaded?.(true)}
            onError={(message) => {
              props.onLoaded?.(false);
              setError(message || openElsewhereHint(m));
            }}
          />
        </MaybeMediaMenu>
      )}
      {props.media ? (
        <View
          layout={{
            paddingTop: 12,
            paddingBottom: controlsBottom,
            paddingLeft: insets.left + 16,
            paddingRight: insets.right + 16,
          }}
        >
          <VideoActionBar
            url={props.url}
            media={props.media}
            dark={error === null}
            sharing={sharing}
          />
        </View>
      ) : null}
    </View>
  );
}
