import { effortBarHeights } from "@t3tools/client-runtime/model-traits";
import { View } from "react-native";

const HEIGHT = 12;

/** Reasoning effort as rising bars, filled up to the current level. */
export function EffortBars(props: { readonly count: number; readonly filled: number }) {
  return (
    <View
      accessible={false}
      className="flex-row items-end"
      style={{ height: HEIGHT, gap: 2 }}
      pointerEvents="none"
    >
      {effortBarHeights(props.count, HEIGHT).map((height, index) => (
        <View
          key={height}
          className="bg-foreground-muted"
          style={{ width: 2, height, opacity: index < props.filled ? 1 : 0.4 }}
        />
      ))}
    </View>
  );
}
