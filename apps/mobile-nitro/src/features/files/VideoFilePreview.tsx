import { msg } from "gt-i18n";
import { useEffect, useRef, useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { mediaLibraryKind } from "../../ui/uikit.ts";
import { VideoPlayerView } from "../../ui/VideoPlayerView.tsx";
import {
  inferMediaMimeType,
  saveMediaUrlToLibrary,
  shareMediaUrl,
  type UrlMediaInfo,
} from "./FilePreviews.tsx";

const SAVED_STATE_MS = 2_000;

function VideoActionBar(props: {
  readonly url: string;
  readonly media: UrlMediaInfo;
  readonly dark?: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const [busy, setBusy] = useState<"save" | "share" | null>(null);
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
          >
            {busy === "share" ? m(msg("Opening share sheet…")) : m(msg("Save or share"))}
          </Text>
        </Pressable>
      )}
      {canSaveToLibrary ? (
        <Pressable
          onPress={handleShare}
          layout={{
            width: 44,
            height: 44,
            alignItems: "center",
            justifyContent: "center",
          }}
          style={props.dark ? { background, cornerRadius: 22 } : undefined}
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

/** Native video player for workspace files, attachments, and inline markdown/forge videos. */
export function VideoFilePreview(props: {
  readonly url: string | null;
  readonly inline?: boolean;
  readonly autoplay?: boolean;
  readonly media?: UrlMediaInfo;
}) {
  const theme = useTheme();
  const m = useMessages();
  const insets = useSafeArea("bottom", "left", "right");
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [aspect, setAspect] = useState<number>(16 / 9);

  if (props.url === null) {
    return (
      <View
        layout={
          props.inline
            ? { height: 210, alignItems: "center", justifyContent: "center" }
            : { flex: 1, alignItems: "center", justifyContent: "center" }
        }
        style={{ background: theme.subtle, cornerRadius: props.inline ? 12 : 0 }}
      >
        <ActivityIndicator />
      </View>
    );
  }

  if (props.inline) {
    const height = Math.round(Math.max(160, Math.min(360, 320 / Math.max(aspect, 0.5))));
    return (
      <View layout={{ width: "100%", gap: 8 }}>
        {error !== null ? (
          <View
            layout={{
              minHeight: 140,
              alignItems: "center",
              justifyContent: "center",
              gap: 10,
              padding: 16,
            }}
            style={{ background: theme.subtle, cornerRadius: 12 }}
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
            layout={{ width: "100%", height, overflow: "hidden" }}
            style={{ background: "#000000", cornerRadius: 12 }}
          >
            <VideoPlayerView
              key={`${props.url}:${attempt}`}
              url={props.url}
              autoplay={props.autoplay ?? false}
              showsControls
              layout={{ flex: 1 }}
              onReady={(width, heightPx) => {
                if (width > 0 && heightPx > 0) setAspect(width / heightPx);
              }}
              onError={(message) =>
                setError(message || m(msg("Open it in Safari or share it to another app.")))
              }
            />
          </View>
        )}
        {props.media ? <VideoActionBar url={props.url} media={props.media} /> : null}
      </View>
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
        <VideoPlayerView
          key={`${props.url}:${attempt}`}
          url={props.url}
          autoplay={props.autoplay ?? false}
          showsControls
          layout={{ flex: 1 }}
          onReady={(width, heightPx) => {
            if (width > 0 && heightPx > 0) setAspect(width / heightPx);
          }}
          onError={(message) =>
            setError(message || m(msg("Open it in Safari or share it to another app.")))
          }
        />
      )}
      {props.media ? (
        <View
          layout={{
            paddingTop: 12,
            paddingBottom: insets.bottom + 12,
            paddingLeft: insets.left + 16,
            paddingRight: insets.right + 16,
          }}
        >
          <VideoActionBar url={props.url} media={props.media} dark={error === null} />
        </View>
      ) : null}
    </View>
  );
}
