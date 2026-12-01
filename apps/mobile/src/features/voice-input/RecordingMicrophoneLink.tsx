import { StackActions } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { Pressable } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { rootNavigationRef } from "../../lib/rootNavigation";
import type { VoiceRecordingMicrophone } from "./voiceInputSession";

export function RecordingMicrophoneLink(props: {
  readonly microphone: VoiceRecordingMicrophone | null;
  readonly className?: string;
  readonly onOpenSettings?: () => void;
}) {
  const gt = useGT();
  const label =
    props.microphone === null
      ? gt("Microphone order")
      : props.microphone.kind === "preferred"
        ? gt("Preferred: {name}", { name: props.microphone.name })
        : props.microphone.name;

  return (
    <Pressable
      accessibilityLabel={label}
      accessibilityHint={gt("Opens Voice settings")}
      accessibilityRole="button"
      className={cn("min-w-0 flex-row items-center gap-1 active:opacity-70", props.className)}
      onPress={() => {
        const root = rootNavigationRef.getRootState();
        if (root && root.routes[root.index]?.name !== "SettingsVoice") {
          props.onOpenSettings?.();
          rootNavigationRef.dispatch({ ...StackActions.push("SettingsVoice"), target: root.key });
        }
      }}
    >
      <Text className="min-w-0 shrink text-xs text-foreground-muted" numberOfLines={1}>
        {label}
      </Text>
      <SymbolView name="chevron.right" size={9} tintColorClassName="accent-foreground-muted" />
    </Pressable>
  );
}
