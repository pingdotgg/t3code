import { T, useGT, useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";
import Reanimated, { ReduceMotion, useAnimatedStyle, withTiming } from "react-native-reanimated";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { cn } from "../../lib/cn";
import type { VoiceOutboxItem } from "./voiceOutbox";
import { useVoiceOutboxItems, useVoiceProgress, voiceOutbox } from "./voiceOutboxRuntime";
import { voiceItemLabel, voiceProgressDisplay } from "./voiceThreadMessages";

/** Eases to each new report; nothing repaints between polls. */
function VoiceProgressMeter(props: { readonly fraction: number; readonly compact: boolean }) {
  const fill = useAnimatedStyle(() => ({
    width: withTiming(`${Math.round(Math.max(0.03, props.fraction) * 100)}%`, {
      duration: 450,
      reduceMotion: ReduceMotion.System,
    }),
  }));
  return (
    <View
      className={cn("h-1 overflow-hidden rounded-full bg-subtle", compact(props.compact))}
      importantForAccessibility="no-hide-descendants"
    >
      <Reanimated.View className="h-full rounded-full bg-primary" style={fill} />
    </View>
  );
}

const compact = (isCompact: boolean) => (isCompact ? "w-10" : "w-16");

/** Where a recording stands, with the ways out once it stopped by itself or while it uploads. */
export function VoiceItemStatus(props: {
  readonly item: VoiceOutboxItem;
  readonly compact?: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { item, compact = false } = props;
  const progress = voiceProgressDisplay(item, useVoiceProgress(item.id), messages);
  const settled = item.phase === "no-speech" || item.phase === "failed";
  const label = voiceItemLabel(item, messages);
  const dismiss = () => {
    if (item.phase !== "uploading") {
      void voiceOutbox.dismiss(item.id);
      return;
    }
    Dialog.confirm({
      title: gt("Discard this recording?"),
      message: gt("It has not reached the voice service yet. The audio is deleted."),
      cancelText: gt("Keep"),
      confirmText: gt("Discard"),
      destructive: true,
      onConfirm: () => void voiceOutbox.dismiss(item.id),
    });
  };
  const textSize = compact ? "text-xs" : "text-sm";
  return (
    <View className={cn("min-w-0 shrink flex-row items-center", compact ? "gap-1.5" : "gap-2")}>
      {settled ? null : progress.fraction === null ? (
        <AppActivityIndicator size="small" colorClassName="accent-icon-muted" />
      ) : (
        <VoiceProgressMeter compact={compact} fraction={progress.fraction} />
      )}
      <Text
        accessibilityLabel={progress.detail ? `${label}, ${progress.detail}` : undefined}
        accessibilityLiveRegion="polite"
        className={cn(
          "min-w-0 shrink font-t3-medium",
          textSize,
          item.phase === "failed" ? "text-danger-foreground" : "text-foreground-muted",
        )}
        numberOfLines={2}
      >
        {label}
        {progress.detail ? (
          <Text className="tabular-nums text-foreground-secondary">{` · ${progress.detail}`}</Text>
        ) : null}
      </Text>
      {item.phase === "failed" ? (
        <Pressable
          accessibilityRole="button"
          className="min-h-7 justify-center px-1 active:opacity-70"
          hitSlop={8}
          onPress={() => void voiceOutbox.retry(item.id)}
        >
          <Text className={cn("font-medium text-foreground", textSize)}>
            <T>Retry</T>
          </Text>
        </Pressable>
      ) : null}
      {settled || item.phase === "uploading" ? (
        <Pressable
          accessibilityLabel={gt("Dismiss recording")}
          accessibilityRole="button"
          className="size-7 items-center justify-center active:opacity-70"
          hitSlop={8}
          onPress={dismiss}
        >
          <SymbolView
            name="xmark"
            size={12}
            tintColorClassName="accent-icon-muted"
            type="monochrome"
          />
        </Pressable>
      ) : null}
    </View>
  );
}

/** Stands in for the "Pending" of a chat row that still waits for its words. */
export function VoiceMessageStatus(props: { readonly voiceId: string }) {
  const item = useVoiceOutboxItems().find((candidate) => candidate.id === props.voiceId);
  return item ? <VoiceItemStatus compact item={item} /> : null;
}
