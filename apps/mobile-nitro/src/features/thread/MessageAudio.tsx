import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useAppForeground, useIsFocused } from "../../lib/screenState.ts";
import { onAppStateChange } from "../../platform/deviceSignals.ts";
import { refreshAssetUrl } from "../../state/assets.ts";
import { type AudioPlayerStatus, createAudioPlayer } from "../../ui/AudioPlayer.ts";
import { fileIconName, Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

/** Where an inline clip's bytes come from: a web URL, or a file the environment signs a URL for. */
export type MessageAudioSource =
  | { readonly uri: string }
  | { readonly resource: AssetResource; readonly srcFragment: string };

const CARD = { width: 280, maxWidth: "100%", marginTop: 4, marginBottom: 4 } as const;
const HEADER = {
  height: 72,
  flexDirection: "row",
  alignItems: "center",
  gap: 12,
  padding: 12,
} as const;
const FILE_ICON = {
  width: 40,
  height: 48,
  alignItems: "center",
  justifyContent: "center",
} as const;
const HEADER_TEXT = { flex: 1, minWidth: 0, gap: 4 } as const;
const CONTROLS = {
  height: 56,
  flexDirection: "row",
  alignItems: "center",
  gap: 12,
  paddingLeft: 12,
  paddingRight: 12,
  paddingBottom: 8,
} as const;
const PLAY_BUTTON = {
  width: 44,
  height: 44,
  alignItems: "center",
  justifyContent: "center",
} as const;
const PROGRESS_COLUMN = { flex: 1, minWidth: 0, gap: 8 } as const;
const PROGRESS_TRACK = { height: 4, flexDirection: "row", overflow: "hidden" } as const;

function timestamp(seconds: number): string {
  const value = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  return `${Math.floor(value / 60)}:${String(value % 60).padStart(2, "0")}`;
}

type Player = ReturnType<typeof createAudioPlayer>;

interface OffscreenClip {
  readonly player: Player;
  status: AudioPlayerStatus | null;
  playWhenLoaded: boolean;
}
interface OffscreenClips {
  readonly byKey: Map<string, OffscreenClip>;
  /**
   * False while the list is covered or gone. React cleans it up before its rows, which must not
   * add to it.
   */
  open: boolean;
}

/**
 * Clips that play on after their row scrolled away. The list hands the row's cell to another row,
 * so the player waits here until the row returns or the clip ends.
 */
export const OffscreenClipsContext = createContext<OffscreenClips | null>(null);

/** The clips of one thread's list. They stop when its screen or the app is no longer in front. */
export function useOffscreenClips(): OffscreenClips {
  const [clips] = useState<OffscreenClips>(() => ({ byKey: new Map(), open: false }));
  const focused = useIsFocused();
  useEffect(() => {
    if (!focused) return;
    setOpen(clips, true);
    const stop = onAppStateChange((state) => {
      if (state === "background") releaseOffscreen(clips);
    });
    return () => {
      stop();
      setOpen(clips, false);
    };
  }, [clips, focused]);
  return clips;
}

function setOpen(clips: OffscreenClips, open: boolean) {
  clips.open = open;
  if (!open) releaseOffscreen(clips);
}

function releaseOffscreen(clips: OffscreenClips | null) {
  for (const { player } of clips?.byKey.values() ?? []) release(player);
  clips?.byKey.clear();
}

function playOffscreen({ byKey }: OffscreenClips, clipKey: string, clip: OffscreenClip) {
  release(byKey.get(clipKey)?.player ?? null);
  byKey.set(clipKey, clip);
  clip.player.setOnStatus((next) => {
    if (byKey.get(clipKey) !== clip) return;
    clip.status = next;
    if (next.isLoaded && clip.playWhenLoaded) {
      clip.playWhenLoaded = false;
      clip.player.play();
    }
    if (!next.didJustFinish && !next.error) return;
    byKey.delete(clipKey);
    release(clip.player);
  });
}

function release(player: Player | null) {
  if (player === null) return;
  player.setOnStatus(undefined);
  player.pause();
  player.release();
}

/**
 * apps/mobile's ThreadInlineFilePreview for audio: a clip a message embeds, played in place.
 * Nothing is fetched and no native player exists until the user plays it.
 */
export function MessageAudio(props: {
  readonly environmentId: EnvironmentId;
  /** Names the clip within the thread. Null when nothing does, and then it stops with its row. */
  readonly clipKey: string | null;
  readonly source: MessageAudioSource;
  readonly name: string;
  /** Opens the clip in the file viewer. */
  readonly onOpen: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const foreground = useAppForeground();
  const focused = useIsFocused();
  // A covered screen stays mounted, and its pause button is out of reach.
  const active = foreground && focused;
  const { clipKey } = props;
  const offscreen = useContext(OffscreenClipsContext);
  const [returning] = useState(() =>
    clipKey === null ? undefined : offscreen?.byKey.get(clipKey),
  );
  const playerRef = useRef<Player | null>(null);
  // Android's player ignores play() until the clip has loaded, so the request waits for it.
  const playRequested = useRef(false);
  const generation = useRef(0);
  const [status, setStatus] = useState<AudioPlayerStatus | null>(returning?.status ?? null);
  const latestStatus = useRef<AudioPlayerStatus | null>(null);
  const [loading, setLoading] = useState(returning?.playWhenLoaded ?? false);
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    if (active) return;
    playRequested.current = false;
    generation.current += 1;
    playerRef.current?.pause();
  }, [active]);
  // A clip still loading when the app or the screen was left does not start on return.
  if (!active && loading) setLoading(false);

  const failed = unavailable || Boolean(status?.error);
  const playing = status?.playing === true || (loading && !failed);

  const load = async () => {
    const request = ++generation.current;
    playRequested.current = true;
    setLoading(true);
    setUnavailable(false);
    // A player still loading from an earlier tap would otherwise answer this request.
    release(playerRef.current);
    playerRef.current = null;
    latestStatus.current = null;
    setStatus(null);
    const { source } = props;
    const url =
      "uri" in source
        ? source.uri
        : await refreshAssetUrl(props.environmentId, source.resource).then(
            (signed) => (signed === null ? null : signed + source.srcFragment),
            () => null,
          );
    if (generation.current !== request) return;
    if (url === null) {
      playRequested.current = false;
      setLoading(false);
      setUnavailable(true);
      return;
    }
    const player = createAudioPlayer();
    attach(player);
    player.load(url);
  };

  const attach = useCallback((player: Player) => {
    playerRef.current = player;
    player.setOnStatus((next) => {
      if (playerRef.current !== player) return;
      latestStatus.current = next;
      if (next.error) playRequested.current = false;
      if (next.isLoaded && playRequested.current) {
        playRequested.current = false;
        player.play();
      }
      setLoading(playRequested.current);
      setStatus(next);
    });
  }, []);

  useEffect(() => {
    const clip = clipKey === null ? undefined : offscreen?.byKey.get(clipKey);
    if (clip && clipKey !== null) {
      offscreen?.byKey.delete(clipKey);
      playRequested.current = clip.playWhenLoaded;
      latestStatus.current = clip.status;
      attach(clip.player);
    }
    return () => {
      generation.current += 1;
      const player = playerRef.current;
      playerRef.current = null;
      const playWhenLoaded = playRequested.current;
      const status = latestStatus.current;
      if (player && clipKey !== null && offscreen?.open && (playWhenLoaded || status?.playing)) {
        playOffscreen(offscreen, clipKey, { player, status, playWhenLoaded });
      } else {
        release(player);
      }
    };
  }, [offscreen, clipKey, attach]);

  const toggle = () => {
    const player = playerRef.current;
    if (playing) {
      playRequested.current = false;
      generation.current += 1;
      setLoading(false);
      player?.pause();
      return;
    }
    if (player === null || status === null || !status.isLoaded || status.error) {
      void load();
      return;
    }
    if (status.didJustFinish || (status.duration > 0 && status.currentTime >= status.duration)) {
      player.seek(0);
    }
    player.play();
  };

  const open = () => {
    playRequested.current = false;
    generation.current += 1;
    setLoading(false);
    playerRef.current?.pause();
    props.onOpen();
  };

  const duration = status?.duration ?? 0;
  const currentTime = status?.currentTime ?? 0;
  const progress = duration > 0 ? Math.min(1, Math.max(0, currentTime / duration)) : 0;
  return (
    <View
      layout={{ ...CARD, borderWidth: 1, overflow: "hidden" }}
      style={{ background: theme.card, borderColor: theme.border, cornerRadius: 12 }}
    >
      <Pressable onPress={open} layout={HEADER}>
        <View layout={FILE_ICON} style={{ background: theme.subtle, cornerRadius: 8 }}>
          <Icon name={fileIconName(props.name)} size={26} color={theme.muted} />
        </View>
        <View layout={HEADER_TEXT}>
          <Text fontSize={14} fontWeight="medium" color={theme.foreground} numberOfLines={1}>
            {props.name}
          </Text>
          <Text fontSize={12} color={theme.muted} numberOfLines={1}>
            {m(msg("Audio"))}
          </Text>
        </View>
        <Icon name="chevron.right" size={12} color={theme.muted} />
      </Pressable>
      <View layout={CONTROLS}>
        <Pressable
          onPress={toggle}
          accessibilityTitle={
            playing ? m(msg("Pause audio")) : failed ? m(msg("Retry audio")) : m(msg("Play audio"))
          }
          layout={PLAY_BUTTON}
          style={{ background: theme.subtle, cornerRadius: 8 }}
        >
          <Icon name={playing ? "pause" : "play.fill"} size={18} color={theme.foreground} />
        </Pressable>
        <View layout={PROGRESS_COLUMN}>
          <View layout={PROGRESS_TRACK} style={{ background: theme.subtle, cornerRadius: 2 }}>
            <View layout={{ flex: progress }} style={{ background: theme.muted }} />
            <View layout={{ flex: 1 - progress }} />
          </View>
          <Text fontSize={12} color={theme.muted} numberOfLines={1}>
            {failed
              ? m(msg("Unavailable · tap play to retry"))
              : loading
                ? m(msg("Loading…"))
                : `${timestamp(currentTime)} / ${status?.isLoaded ? timestamp(duration) : "--:--"}`}
          </Text>
        </View>
      </View>
    </View>
  );
}
