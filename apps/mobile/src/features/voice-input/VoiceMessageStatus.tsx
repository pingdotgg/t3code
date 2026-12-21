import { T, useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import Reanimated, {
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";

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

/** Eases forward to each new report and never back; nothing repaints between polls. */
function VoiceProgressMeter(props: { readonly fraction: number }) {
  const shown = useSharedValue(props.fraction);
  const furthest = useRef(props.fraction);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives a native animation; a lagging report must not pull the bar back
  useEffect(() => {
    if (props.fraction <= furthest.current) return;
    furthest.current = props.fraction;
    shown.value = withTiming(props.fraction, { duration: 450, reduceMotion: ReduceMotion.System });
  }, [props.fraction, shown]);
  const fill = useAnimatedStyle(() => ({
    width: `${Math.max(0.03, Math.min(1, shown.value)) * 100}%`,
  }));
  return (
    <View
      className="h-1 w-full overflow-hidden rounded-full bg-subtle"
      importantForAccessibility="no-hide-descendants"
    >
      <Reanimated.View className="h-full rounded-full bg-primary" style={fill} />
    </View>
  );
}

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
  const inFlight = progress.fraction !== null;
  // A notice says why nothing moves, which matters more than the step it waits in.
  const text = progress.notice ?? label;
  const figure = progress.remaining ?? progress.percent;
  // One grid for every step: the icon, the words, the figure, then the way out at the right
  // edge. Only the words, the figure and the bar's fill change, so nothing jumps.
  return (
    <View className={cn("min-w-0 gap-1", compact ? "w-60 max-w-full" : "w-full")}>
      <View className={cn("min-w-0 flex-row items-center", compact ? "gap-1.5" : "gap-2")}>
        <View
          accessibilityElementsHidden
          className="w-5 items-center justify-center"
          importantForAccessibility="no-hide-descendants"
        >
          {inFlight && !figure ? (
            // Only while nothing is measured: beside a moving bar it would be a second, restless signal.
            <AppActivityIndicator size="small" colorClassName="accent-icon-muted" />
          ) : (
            <SymbolView
              name={item.phase === "failed" ? "exclamationmark.triangle" : "mic"}
              size={compact ? 13 : 15}
              tintColorClassName={
                item.phase === "failed" ? "accent-danger-foreground" : "accent-icon-muted"
              }
              type="monochrome"
            />
          )}
        </View>
        <Pressable
          accessibilityHint={gt`Shows what happened, with the words to copy`}
          accessibilityLabel={spoken}
          accessibilityLiveRegion="polite"
          accessibilityRole="button"
          className="min-h-7 min-w-0 flex-1 justify-center active:opacity-70"
          onPress={openDetails}
        >
          <Text
            className={cn(
              "font-t3-medium",
              textSize,
              item.phase === "failed" ? "text-danger-foreground" : "text-foreground-muted",
            )}
            importantForAccessibility="no"
            numberOfLines={inFlight ? 1 : 3}
          >
            {text}
          </Text>
        </Pressable>
        {figure ? (
          <Text
            className={cn("tabular-nums text-foreground-secondary", textSize)}
            importantForAccessibility="no"
            numberOfLines={1}
          >
            {figure}
          </Text>
        ) : null}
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
        ) : (
          // Held open while sending, so the X never shifts the row when it comes or goes.
          <View className="size-7 items-center justify-center">
            {dismissable ? (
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
        )}
      </View>
      {progress.fraction === null ? null : (
        <VoiceProgressMeter key={item.id} fraction={progress.fraction} />
      )}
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
