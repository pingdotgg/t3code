import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import { VideoPlayerView } from "../../ui/VideoPlayerView.tsx";

/** Native video player for workspace files, attachments, and inline markdown/forge videos. */
export function VideoFilePreview(props: {
  readonly url: string | null;
  readonly inline?: boolean;
  readonly autoplay?: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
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

  if (error !== null) {
    return (
      <View
        layout={
          props.inline
            ? {
                minHeight: 140,
                alignItems: "center",
                justifyContent: "center",
                gap: 10,
                padding: 16,
              }
            : {
                flex: 1,
                alignItems: "center",
                justifyContent: "center",
                gap: 12,
                paddingLeft: 24,
                paddingRight: 24,
              }
        }
        style={{ background: theme.subtle, cornerRadius: props.inline ? 12 : 0 }}
      >
        <Text fontSize={14} color={theme.muted} textAlign="center" numberOfLines={0}>
          {error}
        </Text>
        <Button
          label={m(msg("Try again"))}
          tone="secondary"
          compact={props.inline}
          onPress={() => {
            setError(null);
            setAttempt((value) => value + 1);
          }}
        />
      </View>
    );
  }

  if (props.inline) {
    const height = Math.round(Math.max(160, Math.min(360, 320 / Math.max(aspect, 0.5))));
    return (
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
    );
  }

  return (
    <View layout={{ flex: 1 }} style={{ background: "#000000" }}>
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
  );
}
