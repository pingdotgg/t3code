import { memo, useMemo } from "react";
import { View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { voiceMessageBarCount, voiceMessageLevels } from "./voiceMessageWaveform";

const BAR_HEIGHT = 22;
const BAR_WIDTH = 3;
const BAR_GAP = 2;

/** The voice-note strip at the top of a dictated message's bubble; decoration only. */
export const VoiceMessageWaveform = memo(function VoiceMessageWaveform(props: {
  readonly seed: string;
  readonly text: string;
  readonly accessibilityLabel: string;
}) {
  const bars = useMemo(
    () =>
      voiceMessageLevels(props.seed, voiceMessageBarCount(props.text)).map((level, index) => ({
        id: `${props.seed}:${index}`,
        level,
      })),
    [props.seed, props.text],
  );

  return (
    <View
      accessible
      accessibilityRole="image"
      accessibilityLabel={props.accessibilityLabel}
      className="flex-row items-center gap-2"
    >
      <View className="size-7 items-center justify-center rounded-full bg-user-bubble-foreground/15">
        <SymbolView name="mic" size={13} tintColorClassName="accent-user-bubble-foreground" />
      </View>
      <View className="flex-row items-center" style={{ height: BAR_HEIGHT, gap: BAR_GAP }}>
        {bars.map(({ id, level }) => (
          <View
            key={id}
            className="rounded-full bg-user-bubble-foreground"
            style={{
              width: BAR_WIDTH,
              height: Math.max(BAR_WIDTH, Math.round(level * BAR_HEIGHT)),
              opacity: 0.45 + level * 0.45,
            }}
          />
        ))}
      </View>
    </View>
  );
});
