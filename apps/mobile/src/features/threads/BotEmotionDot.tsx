import {
  BOT_EMOTION_DOT_TONE,
  BOT_EMOTION_TEXT_TONE,
  type BotEmotionTone,
} from "@t3tools/client-runtime/bot-bubble-colors";
import type { BotEmotionLabel } from "@t3tools/contracts";
import type { BotSentMessageMeta } from "@t3tools/shared/toolOutput";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";

const DOT_TONE_CLASS: Readonly<Record<BotEmotionTone, string>> = {
  muted: "bg-foreground-muted",
  secondary: "bg-foreground-secondary",
  emerald: "bg-adaptive-emerald-600-400",
  fuchsia: "bg-adaptive-fuchsia-600-300",
  sky: "bg-adaptive-sky-600-400",
  violet: "bg-adaptive-violet-600-400",
  warning: "bg-warning-foreground",
  amber: "bg-adaptive-amber-700-300",
  rose: "bg-adaptive-rose-600-400",
};

const TEXT_TONE_CLASS: Readonly<Record<BotEmotionTone, string>> = {
  muted: "text-foreground-muted",
  secondary: "text-foreground-secondary",
  emerald: "text-adaptive-emerald-600-400",
  fuchsia: "text-adaptive-fuchsia-600-300",
  sky: "text-adaptive-sky-600-400",
  violet: "text-adaptive-violet-600-400",
  warning: "text-warning-foreground",
  amber: "text-adaptive-amber-700-300",
  rose: "text-adaptive-rose-600-400",
};

export function botEmotionDotClassName(emotion: BotEmotionLabel | undefined): string {
  return DOT_TONE_CLASS[BOT_EMOTION_DOT_TONE[emotion ?? "neutral"]];
}

export function BotEmotionDotButton(props: {
  readonly meta: BotSentMessageMeta;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly className?: string;
}) {
  const gt = useGT();
  const label = props.meta.emotion
    ? gt`Bot message tone: ${{ emotion: props.meta.emotion }}`
    : gt`Bot message details`;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ expanded: props.expanded }}
      hitSlop={10}
      onPress={props.onToggle}
      className={cn(
        "size-5 shrink-0 items-center justify-center rounded-full active:opacity-70",
        props.className,
      )}
    >
      <View
        className={cn(
          "size-1.5 rounded-full",
          botEmotionDotClassName(props.meta.emotion),
          props.expanded && "scale-125",
        )}
      />
    </Pressable>
  );
}

export function BotEmotionInspector(props: {
  readonly meta: BotSentMessageMeta;
  readonly className?: string;
}) {
  return (
    <View
      className={cn(
        "mt-1.5 self-start flex-row flex-wrap items-center gap-1 rounded-md border border-border bg-card px-2 py-0.5",
        props.className,
      )}
    >
      <Text className="font-mono text-2xs text-foreground-muted">send_message</Text>
      {props.meta.emotion !== undefined ? (
        <>
          <Text className="font-mono text-2xs text-foreground-muted">·</Text>
          <Text className="font-mono text-2xs text-foreground-muted">
            emotion:{" "}
            <Text
              className={cn(
                "font-mono text-2xs",
                TEXT_TONE_CLASS[BOT_EMOTION_TEXT_TONE[props.meta.emotion]],
              )}
            >
              {props.meta.emotion}
            </Text>
          </Text>
        </>
      ) : null}
      <Text className="font-mono text-2xs text-foreground-muted">·</Text>
      <Text className="font-mono text-2xs text-foreground-muted">
        final: {props.meta.final ? "true" : "false"}
      </Text>
    </View>
  );
}
