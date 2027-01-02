import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { createContext, useContext, useEffect, useState, useSyncExternalStore } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useAppForeground, useIsFocused } from "../../lib/screenState.ts";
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

interface ClipState {
  readonly status: AudioPlayerStatus | null;
  readonly loading: boolean;
  readonly unavailable: boolean;
}
const IDLE: ClipState = { status: null, loading: false, unavailable: false };

/**
 * A clip and its player, apart from the row that shows it: the list gives a row's cell to another
 * message after a scroll. Without a row it stays only until it ends or is paused.
 */
class Clip {
  #state = IDLE;
  #player: ReturnType<typeof createAudioPlayer> | null = null;
  /** Play was tapped, and the clip has not ended or been paused since. */
  #wanted = false;
  #request = 0;
  readonly #rows = new Set<() => void>();

  readonly getState = () => this.#state;
  readonly subscribe = (row: () => void) => {
    this.#rows.add(row);
    return () => {
      this.#rows.delete(row);
      this.#releaseUnused();
    };
  };

  #set(next: Partial<ClipState>) {
    this.#state = { ...this.#state, ...next };
    for (const row of this.#rows) row();
  }

  #releaseUnused() {
    if (this.#rows.size === 0 && !this.#wanted) this.release();
  }

  release() {
    const player = this.#player;
    this.#player = null;
    this.#wanted = false;
    this.#request += 1;
    this.#set(IDLE);
    player?.setOnStatus(undefined);
    player?.pause();
    player?.release();
  }

  pause() {
    this.#wanted = false;
    this.#request += 1;
    if (this.#state.loading) this.#set({ loading: false });
    this.#player?.pause();
    this.#releaseUnused();
  }

  play(resolveUrl: () => Promise<string | null>) {
    const { status } = this.#state;
    const player = this.#player;
    if (player === null || status === null || !status.isLoaded || status.error) {
      void this.#load(resolveUrl);
      return;
    }
    this.#wanted = true;
    if (status.didJustFinish || (status.duration > 0 && status.currentTime >= status.duration)) {
      player.seek(0);
    }
    player.play();
  }

  async #load(resolveUrl: () => Promise<string | null>) {
    // A player still loading from an earlier tap would otherwise answer this request.
    this.release();
    const request = this.#request;
    this.#wanted = true;
    this.#set({ loading: true });
    const url = await resolveUrl();
    if (this.#request !== request) return;
    if (url === null) {
      this.#wanted = false;
      this.#set({ loading: false, unavailable: true });
      this.#releaseUnused();
      return;
    }
    const player = createAudioPlayer();
    this.#player = player;
    player.setOnStatus((status) => {
      if (this.#player !== player) return;
      // Android's player ignores play() until the clip has loaded, so the request waits for it.
      const start = status.isLoaded && this.#state.loading;
      this.#set({ status, loading: this.#state.loading && !status.isLoaded && !status.error });
      if (start) player.play();
      if (!status.didJustFinish && !status.error) return;
      this.#wanted = false;
      this.#releaseUnused();
    });
    player.load(url);
  }
}

/** The clips of the thread on screen, so that one plays on after its row scrolled away. */
export const ThreadClipsContext = createContext<Map<string, Clip> | null>(null);

/** One thread's clips. They stop when its screen or the app is no longer in front. */
export function useThreadClips(): Map<string, Clip> {
  const [clips] = useState(() => new Map<string, Clip>());
  const active = useInFront();
  useEffect(() => {
    if (!active) for (const clip of clips.values()) clip.pause();
  }, [active, clips]);
  useEffect(
    () => () => {
      for (const clip of clips.values()) clip.release();
    },
    [clips],
  );
  return clips;
}

/** A covered screen stays mounted, with its pause button out of reach. */
function useInFront(): boolean {
  const foreground = useAppForeground();
  const focused = useIsFocused();
  return foreground && focused;
}

function threadClip(clips: Map<string, Clip> | null, clipKey: string | null): Clip | null {
  if (clips === null || clipKey === null) return null;
  const clip = clips.get(clipKey) ?? new Clip();
  clips.set(clipKey, clip);
  return clip;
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
  const active = useInFront();
  const [ownClip] = useState(() => new Clip());
  useEffect(() => () => ownClip.release(), [ownClip]);
  const clip = threadClip(useContext(ThreadClipsContext), props.clipKey) ?? ownClip;
  const { status, loading, unavailable } = useSyncExternalStore(clip.subscribe, clip.getState);

  useEffect(() => {
    if (!active) clip.pause();
  }, [active, clip]);

  const failed = unavailable || Boolean(status?.error);
  const playing = status?.playing === true || (loading && !failed);

  const resolveUrl = async () => {
    const { source } = props;
    if ("uri" in source) return source.uri;
    const signed = await refreshAssetUrl(props.environmentId, source.resource).catch(() => null);
    return signed === null ? null : signed + source.srcFragment;
  };

  const toggle = () => (playing ? clip.pause() : clip.play(resolveUrl));

  const open = () => {
    clip.pause();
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
