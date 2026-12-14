// fork: audio-seek. The inline audio card's progress bar, draggable to seek like web's range input.
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View, type GestureResponderEvent } from "react-native";

const ACCESSIBILITY_STEP_SECONDS = 10;
const clamp = (value: number) => Math.min(1, Math.max(0, value));

export function ForkAudioSeek(props: {
  readonly duration: number;
  readonly currentTime: number;
  readonly onSeek: (seconds: number) => Promise<void>;
}) {
  const gt = useGT();
  const [width, setWidth] = useState(0);
  // Where the finger is, held until the player reports the seek, so the bar never jumps back.
  const [drag, setDrag] = useState<number | null>(null);
  const { duration, currentTime } = props;
  const seekable = duration > 0;
  const progress = drag ?? (seekable ? clamp(currentTime / duration) : 0);
  const at = (event: GestureResponderEvent) =>
    width > 0 ? clamp(event.nativeEvent.locationX / width) : 0;
  const seek = (seconds: number) =>
    void props
      .onSeek(Math.min(duration, Math.max(0, seconds)))
      .catch(() => {})
      .finally(() => setDrag(null));
  return (
    <View
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel={gt`Seek audio`}
      accessibilityValue={{ min: 0, max: Math.round(duration), now: Math.round(currentTime) }}
      accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
      onAccessibilityAction={(event) =>
        seek(
          currentTime +
            (event.nativeEvent.actionName === "increment" ? 1 : -1) * ACCESSIBILITY_STEP_SECONDS,
        )
      }
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
      onStartShouldSetResponder={() => seekable}
      onResponderTerminationRequest={() => false}
      onResponderGrant={(event) => setDrag(at(event))}
      onResponderMove={(event) => setDrag(at(event))}
      onResponderRelease={(event) => seek(at(event) * duration)}
      onResponderTerminate={() => setDrag(null)}
      hitSlop={{ top: 8, bottom: 8 }}
      className="h-4 justify-center"
    >
      <View pointerEvents="none" className="h-1 overflow-hidden rounded-full bg-subtle">
        <View className="h-1 bg-foreground-muted" style={{ width: `${progress * 100}%` }} />
      </View>
    </View>
  );
}
