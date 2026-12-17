import { useGT, useMessages } from "gt-react-native";
import { useSyncExternalStore } from "react";
import { Pressable, View } from "react-native";
import Animated, { FadeInUp, FadeOut, ReduceMotion } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { cn } from "../../lib/cn";
import {
  describeRecordingSilence,
  dismissRecordingSilence,
  getRecordingSilenceNotice,
  subscribeRecordingSilence,
} from "./recordingSilenceWatch";

const ENTERING = FadeInUp.duration(220).reduceMotion(ReduceMotion.System);
const EXITING = FadeOut.duration(160).reduceMotion(ReduceMotion.System);

/** Says on any screen that the running recording has no sound, or how it recovered. */
export function RecordingSilenceBanner() {
  const notice = useSyncExternalStore(subscribeRecordingSilence, getRecordingSilenceNotice);
  const insets = useSafeAreaInsets();
  const resolve = useMessages();
  const gt = useGT();
  if (!notice) return null;
  const { title, text } = describeRecordingSilence(notice, resolve);
  const danger = notice.kind === "silent";
  return (
    <View
      pointerEvents="box-none"
      className="absolute inset-x-0 top-0"
      style={{
        paddingTop: insets.top + 8,
        paddingLeft: insets.left + 12,
        paddingRight: insets.right + 12,
      }}
    >
      <Animated.View
        entering={ENTERING}
        exiting={EXITING}
        accessibilityRole="alert"
        accessibilityLiveRegion={danger ? "assertive" : "polite"}
        className={cn(
          "flex-row items-start gap-3 rounded-2xl border p-4 shadow-md shadow-black/10",
          danger ? "border-danger-border bg-danger" : "border-border bg-card",
        )}
      >
        <View className="pt-0.5">
          <SymbolView
            name={danger ? "exclamationmark.triangle" : "mic"}
            size={18}
            tintColorClassName={danger ? "accent-danger-foreground" : "accent-icon"}
          />
        </View>
        <View className="min-w-0 flex-1 gap-1">
          <AppText
            textRole="headline"
            className={danger ? "text-danger-foreground" : "text-foreground"}
          >
            {title}
          </AppText>
          <AppText
            textRole="footnote"
            className={danger ? "text-danger-foreground" : "text-foreground-muted"}
          >
            {text}
          </AppText>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Dismiss microphone warning`}
          onPress={dismissRecordingSilence}
          hitSlop={10}
          className="min-h-6 min-w-6 items-center justify-center active:opacity-60"
        >
          <SymbolView
            name="xmark"
            size={14}
            tintColorClassName={danger ? "accent-danger-foreground" : "accent-icon-muted"}
          />
        </Pressable>
      </Animated.View>
    </View>
  );
}
