import { spokenOutcomeLabel } from "@t3tools/client-runtime/voice-updates";
import type { SpokenOutcome } from "@t3tools/shared/toolOutput";
import { useMessages } from "gt-react-native";
import { View, type ColorValue } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";

/** A line an agent said with `speak_to_user`, and what became of the audio. */
export function SpokenMessageRow(props: {
  readonly text: string;
  readonly spoken: SpokenOutcome;
  readonly iconColor: ColorValue;
}) {
  const m = useMessages();
  const outcome = spokenOutcomeLabel(props.spoken, m);
  const notSpoken = props.spoken.state === "not_spoken";
  return (
    <View className="mb-1 flex-row items-start gap-2 px-1">
      <View className="pt-0.5">
        <SymbolView
          name={notSpoken ? "speaker.slash" : "speaker.wave.2"}
          size={14}
          tintColor={props.iconColor}
          type="monochrome"
        />
      </View>
      <View className="min-w-0 flex-1 gap-0.5">
        <Text selectable className="font-sans text-sm text-foreground">
          {props.text}
        </Text>
        {outcome === null ? null : (
          <Text className="font-sans text-xs text-foreground-muted">{outcome}</Text>
        )}
      </View>
    </View>
  );
}
