import type { BotEmotionLabel } from "@t3tools/contracts";
import type { BotSentMessageMeta } from "@t3tools/shared/toolOutput";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";

const BOT_EMOTION_DOT_CLASS: Readonly<Record<BotEmotionLabel, string>> = {
  neutral: "bg-foreground-muted",
  happy: "bg-adaptive-emerald-600-400",
  excited: "bg-adaptive-fuchsia-600-300",
  thinking: "bg-adaptive-sky-600-400",
  surprised: "bg-adaptive-violet-600-400",
  concerned: "bg-warning-foreground",
  sad: "bg-foreground-secondary",
  apologetic: "bg-adaptive-rose-600-400",
};

const BOT_EMOTION_TEXT_CLASS: Readonly<Record<BotEmotionLabel, string>> = {
  neutral: "text-foreground-muted",
  happy: "text-adaptive-emerald-600-400",
  excited: "text-adaptive-fuchsia-600-300",
  thinking: "text-adaptive-sky-600-400",
  surprised: "text-adaptive-violet-600-400",
  concerned: "text-adaptive-amber-700-300",
  sad: "text-foreground-secondary",
  apologetic: "text-adaptive-rose-600-400",
};

export function botEmotionDotClassName(emotion: BotEmotionLabel | undefined): string {
  return BOT_EMOTION_DOT_CLASS[emotion ?? "neutral"];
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
            <Text className={cn("font-mono text-2xs", BOT_EMOTION_TEXT_CLASS[props.meta.emotion])}>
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
