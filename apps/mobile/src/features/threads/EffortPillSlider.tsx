import * as Haptics from "expo-haptics";
import { useRef, useState } from "react";
import { View, type GestureResponderEvent } from "react-native";

import { effortStepAt } from "./thread-settings-sheet-state";

const TRACK_HEIGHT = 56;
const INSET = 6;
const THUMB = TRACK_HEIGHT - 2 * INSET;
const DOT = 8;

/** The reasoning panel's track: a filled pill with a dot per level and a thumb that snaps to them. */
export function EffortPillSlider(props: {
  readonly steps: number;
  readonly value: number;
  readonly accessibilityLabel: string;
  readonly valueLabel: string;
  readonly onChange: (value: number) => void;
}) {
  const [width, setWidth] = useState(0);
  // The level under the finger while dragging; committed once on release.
  const [drag, setDrag] = useState<number | null>(null);
  // A tap grants and releases before React re-renders, so release reads the ref.
  const dragRef = useRef<number | null>(null);
  const last = props.steps - 1;
  const index = drag ?? props.value;
  const travel = Math.max(0, width - 2 * INSET - THUMB);
  const at = (step: number) => INSET + (last > 0 ? (travel * step) / last : 0);

  const track = (event: GestureResponderEvent) => {
    const next = effortStepAt({
      x: event.nativeEvent.locationX,
      width,
      inset: INSET,
      thumb: THUMB,
      steps: props.steps,
    });
    if (next === (dragRef.current ?? props.value)) return;
    void Haptics.selectionAsync().catch(() => undefined);
    dragRef.current = next;
    setDrag(next);
  };
  const release = () => {
    const next = dragRef.current;
    dragRef.current = null;
    setDrag(null);
    if (next !== null && next !== props.value) props.onChange(next);
  };
  const stepBy = (delta: number) => {
    const next = Math.min(last, Math.max(0, props.value + delta));
    if (next !== props.value) props.onChange(next);
  };

  return (
    <View
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel={props.accessibilityLabel}
      accessibilityValue={{ text: props.valueLabel }}
      accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
      onAccessibilityAction={(event) =>
        stepBy(event.nativeEvent.actionName === "increment" ? 1 : -1)
      }
      className="rounded-full bg-subtle-strong"
      style={{ height: TRACK_HEIGHT }}
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
      onStartShouldSetResponder={() => true}
      onMoveShouldSetResponder={() => true}
      // A sheet's dismiss pan must not take over a horizontal drag on the track.
      onResponderTerminationRequest={() => false}
      onResponderGrant={track}
      onResponderMove={track}
      onResponderRelease={release}
      onResponderTerminate={release}
    >
      {/* Children ignore touches so locationX stays relative to the track. */}
      <View
        pointerEvents="none"
        className="absolute rounded-full bg-primary"
        style={{ left: 0, top: 0, bottom: 0, width: at(index) + THUMB + INSET }}
      />
      {Array.from({ length: props.steps }, (_, step) => (
        <View
          key={step}
          pointerEvents="none"
          className={
            step <= index
              ? "absolute rounded-full bg-white/40"
              : "absolute rounded-full bg-foreground/20"
          }
          style={{
            left: at(step) + (THUMB - DOT) / 2,
            top: (TRACK_HEIGHT - DOT) / 2,
            width: DOT,
            height: DOT,
          }}
        />
      ))}
      <View
        pointerEvents="none"
        className="absolute rounded-full bg-white"
        style={{
          left: at(index),
          top: INSET,
          width: THUMB,
          height: THUMB,
          shadowColor: "#000000",
          shadowOpacity: 0.15,
          shadowRadius: 4,
          shadowOffset: { width: 0, height: 1 },
          elevation: 2,
        }}
      />
    </View>
  );
}
