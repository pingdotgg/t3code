import { View } from "nitro-ui-renderer";

import { useTheme } from "../../ui/theme.ts";

const WAVEFORM_BAR_WIDTH = 3;
const WAVEFORM_BAR_GAP = 2;
const WAVEFORM_BAR_STEP = WAVEFORM_BAR_WIDTH + WAVEFORM_BAR_GAP;
const WAVEFORM_BAR_MIN_HEIGHT = 3;
const WAVEFORM_FALLBACK_BARS = 24;

export function Waveform(props: {
  readonly levels: ReadonlyArray<number>;
  readonly width: number;
  readonly top: number;
  readonly height: number;
}) {
  const theme = useTheme();
  const barCount = Math.min(
    props.levels.length,
    props.width > 0
      ? Math.max(1, Math.floor((props.width + WAVEFORM_BAR_GAP) / WAVEFORM_BAR_STEP))
      : WAVEFORM_FALLBACK_BARS,
  );
  const visibleLevels = props.levels.slice(props.levels.length - barCount);
  const barStyle = { background: theme.secondary, cornerRadius: WAVEFORM_BAR_WIDTH / 2 };
  const maxDelta = props.height - WAVEFORM_BAR_MIN_HEIGHT;
  return (
    <View
      isUserInteractionEnabled={false}
      layout={{
        position: "absolute",
        top: props.top,
        left: 0,
        right: 0,
        height: props.height,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        overflow: "hidden",
      }}
    >
      {visibleLevels.map((value, index) => (
        <View
          // Bars are positional: index is the slot, its height the level shifting through it.
          // oxlint-disable-next-line react/no-array-index-key
          key={index}
          layout={{
            width: WAVEFORM_BAR_WIDTH,
            height: WAVEFORM_BAR_MIN_HEIGHT + value * maxDelta,
          }}
          style={barStyle}
        />
      ))}
    </View>
  );
}
