import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";
import Reanimated, { ReduceMotion, useAnimatedStyle, withTiming } from "react-native-reanimated";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { cn } from "../../lib/cn";
import { canDismissVoiceItem, failedEarlierOf, type VoiceOutboxItem } from "./voiceOutbox";
import {
  setVoiceSteering,
  useVoiceOutboxItems,
  useVoiceProgress,
  voiceOutbox,
} from "./voiceOutboxRuntime";
import { copyVoiceWords, hasVoiceAudio, shareVoiceAudio } from "./voiceRescue";
import {
  canToggleVoiceSteering,
  voiceFailureDetail,
  voiceItemLabel,
  voiceItemSteers,
  voiceItemWords,
  voiceProgressDisplay,
} from "./voiceThreadMessages";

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
  const rawProgress = useVoiceProgress(item.id);
  const progress = voiceProgressDisplay(item, rawProgress, messages);
  // The chat would not take it yet; waiting for the next try is no one's only option.
  const canTryNow = rawProgress?.stage === "delivery-retry" && item.phase === "processing";
  const settled = item.phase === "no-speech" || item.phase === "failed";
  const words = voiceItemWords(item);
  // Every state but sending has a way out; words heard so far go to the draft instead of away.
  const dismissable = canDismissVoiceItem(item, rawProgress);
  // Where nothing more will come by itself, the words are the way out, so it says where they go.
  const keepsWords =
    words.length > 0 &&
    (item.phase === "failed" ||
      (item.phase === "processing" && rawProgress?.stage === "unreachable"));
  const label = voiceItemLabel(item, messages);
  const spoken = [label, progress.percent, progress.remaining, progress.notice]
    .filter(Boolean)
    .join(", ");
  const dismiss = () => {
    const confirmed = () => void voiceOutbox.dismiss(item.id);
    if (item.phase === "uploading") {
      Dialog.confirm({
        title: gt`Discard this recording?`,
        message: gt`It has not reached the voice service yet. The audio is deleted.`,
        cancelText: gt`Keep`,
        confirmText: gt`Discard`,
        destructive: true,
        onConfirm: confirmed,
      });
      return;
    }
    // Still on its way: stopping it costs the full transcript, so it is asked once.
    if (item.phase === "processing" && rawProgress?.stage !== "unreachable") {
      Dialog.confirm({
        title: gt`Stop waiting for the transcript?`,
        message: words
          ? gt`The words heard so far go into the message field. The recording is deleted.`
          : gt`The recording is deleted.`,
        cancelText: gt`Keep waiting`,
        confirmText: words ? gt`To draft` : gt`Discard`,
        destructive: !words,
        onConfirm: confirmed,
      });
      return;
    }
    confirmed();
  };
  const [copied, setCopied] = useState(false);
  // What happened in full, and the words or the audio to take elsewhere, whatever the phase.
  const openDetails = () => {
    const detail = voiceFailureDetail(item, label);
    const audio = hasVoiceAudio(item);
    Dialog.alert(
      gt`Voice message`,
      [
        progress.notice ? `${label} · ${progress.notice}` : label,
        detail ? gt`Details: ${{ detail }}` : null,
        words ? null : audio ? gt`No words yet. You can share the recording itself.` : null,
      ]
        .filter(Boolean)
        .join("\n\n"),
      [
        ...(words ? [{ text: gt`Copy words`, onPress: () => copyVoiceWords(item) }] : []),
        ...(audio ? [{ text: gt`Share recording`, onPress: () => shareVoiceAudio(item) }] : []),
        { text: gt`Close`, style: "cancel" as const },
      ],
    );
  };
  const textSize = compact ? "text-xs" : "text-sm";
  return (
    <View className={cn("min-w-0 shrink flex-row items-center", compact ? "gap-1.5" : "gap-2")}>
      {settled ? null : progress.fraction === null ? (
        <AppActivityIndicator size="small" colorClassName="accent-icon-muted" />
      ) : (
        <>
          <VoiceProgressMeter compact={compact} fraction={progress.fraction} />
          {/* Fixed columns: the numbers change every second, the words around them must not move. */}
          <Text
            className={cn(
              "text-right font-t3-medium tabular-nums text-foreground-secondary",
              textSize,
              compact ? "w-9" : "w-11",
            )}
            importantForAccessibility="no"
            numberOfLines={1}
          >
            {progress.percent}
          </Text>
        </>
      )}
      <Pressable
        accessibilityHint={gt`Shows what happened, with the words to copy`}
        accessibilityLabel={spoken}
        accessibilityLiveRegion="polite"
        accessibilityRole="button"
        className="min-h-7 min-w-0 shrink justify-center active:opacity-70"
        onPress={openDetails}
      >
        <Text
          className={cn(
            "font-t3-medium",
            textSize,
            item.phase === "failed" ? "text-danger-foreground" : "text-foreground-muted",
          )}
          importantForAccessibility="no"
          numberOfLines={2}
        >
          {progress.notice ? `${label} · ${progress.notice}` : label}
        </Text>
      </Pressable>
      {progress.fraction === null ? null : (
        <Text
          className={cn(
            "text-right tabular-nums text-foreground-secondary",
            textSize,
            compact ? "w-[72px]" : "w-20",
          )}
          importantForAccessibility="no"
          numberOfLines={1}
        >
          {progress.remaining ?? ""}
        </Text>
      )}
      {item.phase === "failed" ? (
        <Pressable
          accessibilityLabel={words ? gt`Copy words` : gt`Share recording`}
          accessibilityRole="button"
          className="size-7 items-center justify-center active:opacity-70"
          hitSlop={8}
          onPress={() => {
            if (!words) {
              if (hasVoiceAudio(item)) shareVoiceAudio(item);
              else openDetails();
              return;
            }
            copyVoiceWords(item);
            setCopied(true);
            setTimeout(() => setCopied(false), 1_500);
          }}
        >
          <SymbolView
            name={copied ? "checkmark" : words ? "doc.on.doc" : "square.and.arrow.up"}
            size={13}
            tintColorClassName="accent-icon-muted"
            type="monochrome"
          />
        </Pressable>
      ) : null}
      {item.phase === "failed" || canTryNow ? (
        <Pressable
          accessibilityRole="button"
          className="min-h-7 justify-center px-1 active:opacity-70"
          hitSlop={8}
          onPress={() => void voiceOutbox.retry(item.id)}
        >
          <Text className={cn("font-medium text-foreground", textSize)}>
            {canTryNow ? <T>Try now</T> : <T>Retry</T>}
          </Text>
        </Pressable>
      ) : null}
      {keepsWords ? (
        <Pressable
          accessibilityHint={gt`Moves the words into the message field`}
          accessibilityRole="button"
          className="min-h-7 justify-center px-1 active:opacity-70"
          hitSlop={8}
          onPress={dismiss}
        >
          <Text className={cn("font-medium text-foreground", textSize)}>
            <T>To draft</T>
          </Text>
        </Pressable>
      ) : dismissable ? (
        <Pressable
          accessibilityLabel={gt`Dismiss recording`}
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

/**
 * Stands in for the "Pending" of a chat row that still waits for its words. A steering one can
 * still be sent to the queue instead, the way back from the queue's "Send now".
 */
export function VoiceMessageStatus(props: {
  readonly voiceId: string;
  /** Only the chat offers it; a list row just reports. */
  readonly offersQueue?: boolean;
}) {
  const gt = useGT();
  const items = useVoiceOutboxItems();
  const item = items.find((candidate) => candidate.id === props.voiceId);
  if (!item) return null;
  // The message waits for an earlier recording it carries that failed: that one needs the user.
  const blocking = failedEarlierOf(item, items)[0] ?? item;
  const canQueue =
    props.offersQueue === true && voiceItemSteers(item) && canToggleVoiceSteering(item, false);
  if (!canQueue) return <VoiceItemStatus compact item={blocking} />;
  return (
    <View className="min-w-0 shrink gap-1">
      <VoiceItemStatus compact item={blocking} />
      <Pressable
        accessibilityHint={gt`Undo, keep this voice message in the queue`}
        accessibilityRole="button"
        className="min-h-7 flex-row items-center gap-1 self-end px-1 active:opacity-70"
        hitSlop={8}
        onPress={() => {
          setVoiceSteering(item, false).catch((error: unknown) =>
            Dialog.alert(
              gt`Could not change this message`,
              error instanceof Error ? error.message : String(error),
            ),
          );
        }}
      >
        <SymbolView
          name="arrow.uturn.backward"
          size={11}
          tintColorClassName="accent-icon-muted"
          type="monochrome"
        />
        <Text className="text-xs font-t3-medium text-foreground-muted">
          <T>Queue instead</T>
        </Text>
      </Pressable>
    </View>
  );
}
