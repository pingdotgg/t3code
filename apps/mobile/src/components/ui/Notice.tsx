import { useGT } from "gt-react-native";
import { useEffect } from "react";
import { AccessibilityInfo, Platform, Pressable, View } from "react-native";

import { cn } from "../../lib/cn";
import { AppText } from "./AppText";
import { SymbolView, type AppSymbolName } from "./AppSymbol";
import { GlassSurface } from "./GlassSurface";

const TONES = {
  default: {
    surface: "border-border bg-card",
    text: "text-foreground",
    icon: "accent-icon-muted",
  },
  warning: {
    surface: "border-warning-border bg-warning",
    text: "text-warning-foreground",
    icon: "accent-warning-foreground",
  },
  danger: {
    surface: "border-danger-border bg-danger",
    text: "text-danger-foreground",
    icon: "accent-danger-foreground",
  },
} as const;

export function Notice(props: {
  readonly title?: string;
  readonly message: string;
  readonly tone?: keyof typeof TONES;
  readonly icon?: AppSymbolName;
  readonly iconTone?: "default" | "danger";
  readonly floating?: boolean;
  readonly onDismiss?: () => void;
  readonly dismissLabel?: string;
}) {
  const gt = useGT();
  const tone = TONES[props.tone ?? "default"];
  const announcement = props.title ? `${props.title} ${props.message}` : props.message;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- announces the message to VoiceOver through AccessibilityInfo
  useEffect(() => {
    // Live regions reach TalkBack; VoiceOver needs an explicit announcement.
    if (Platform.OS === "ios") AccessibilityInfo.announceForAccessibility(announcement);
  }, [announcement]);

  const content = (
    <View className="flex-row items-start gap-3">
      {props.icon ? (
        <View className="pt-0.5">
          <SymbolView
            name={props.icon}
            size={16}
            tintColorClassName={props.iconTone === "danger" ? TONES.danger.icon : tone.icon}
          />
        </View>
      ) : null}
      <View className="min-w-0 flex-1 gap-0.5">
        {props.title ? (
          <AppText selectable className={cn("text-base font-t3-semibold", tone.text)}>
            {props.title}
          </AppText>
        ) : null}
        <AppText
          selectable
          textRole="footnote"
          accessibilityLiveRegion="polite"
          className={cn(tone.text, !props.floating && !props.title && "font-t3-medium")}
        >
          {props.message}
        </AppText>
      </View>
      {props.onDismiss ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={props.dismissLabel ?? gt`Dismiss message`}
          onPress={props.onDismiss}
          hitSlop={10}
          className="min-h-6 min-w-6 items-center justify-center active:opacity-60"
        >
          <SymbolView name="xmark" size={14} tintColorClassName={tone.icon} />
        </Pressable>
      ) : null}
    </View>
  );
  if (props.floating && Platform.OS === "ios")
    return (
      <GlassSurface className="p-4" style={{ borderRadius: 20 }}>
        {content}
      </GlassSurface>
    );
  return (
    <View className={cn("rounded-2xl border px-3.5 py-3", tone.surface, props.floating && "p-4")}>
      {content}
    </View>
  );
}
