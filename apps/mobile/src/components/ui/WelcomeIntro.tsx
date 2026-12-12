import { useEffect, useRef, useState, type ReactNode } from "react";
import { useWindowDimensions, View, type ImageSourcePropType } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Animated, {
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";
import {
  contentOpacity,
  duration,
  layers,
  maxLoadWait,
  motion,
} from "@t3tools/client-runtime/welcome-motion";

const sources = {
  horizon: require("../../../assets/welcome-motion/horizon.jpg"),
  orbits: require("../../../assets/welcome-motion/orbits.png"),
  mark: require("../../../assets/welcome-motion/mark.png"),
  light: require("../../../assets/welcome-motion/light.png"),
  trail: require("../../../assets/welcome-motion/trail.png"),
  spark: require("../../../assets/welcome-motion/spark.png"),
} satisfies Record<(typeof layers)[number]["name"], ImageSourcePropType>;

function LayerImage({
  layer,
  clock,
  unit,
  ready,
}: {
  layer: (typeof layers)[number];
  clock: SharedValue<number>;
  unit: number;
  ready: () => void;
}) {
  const style = useAnimatedStyle(() => {
    const frame = motion(layer, clock.get());
    return {
      opacity: frame.opacity,
      transform: [
        { translateX: frame.x * unit },
        { translateY: frame.y * unit },
        { rotate: frame.rotation + "rad" },
        { scaleX: frame.scaleX },
        { scaleY: frame.scaleY },
      ],
    };
  });
  return (
    <Animated.Image
      accessible={false}
      source={sources[layer.name]}
      resizeMode="stretch"
      fadeDuration={0}
      onLoadEnd={ready}
      style={[
        {
          position: "absolute",
          left: 0,
          top: 0,
          width: layer.width * unit,
          height: layer.height * unit,
        },
        style,
      ]}
    />
  );
}

export function WelcomeIntro({ children }: { children: ReactNode }) {
  const insets = useSafeAreaInsets();
  const window = useWindowDimensions();
  const availableHeight = window.height - insets.top - insets.bottom;
  const width = Math.max(
    0,
    Math.min(
      window.width - insets.left - insets.right,
      600,
      (Math.max(140, availableHeight - 322) * 640) / 380,
    ),
  );
  const reduced = useReducedMotion();
  const clock = useSharedValue(reduced ? duration : 0);
  const waiting = useRef(layers.length);
  const [ready, setReady] = useState(false);
  const contentStyle = useAnimatedStyle(() => ({ opacity: contentOpacity(clock.get()) }));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Start the native clock when the images load or the timer expires, whichever comes first.
  useEffect(() => {
    if (reduced) return;
    if (ready) {
      clock.set(withTiming(duration, { duration, easing: Easing.linear }));
      return;
    }
    const timeout = setTimeout(() => setReady(true), maxLoadWait);
    return () => clearTimeout(timeout);
  }, [clock, ready, reduced]);
  function onLayerLoaded() {
    if (--waiting.current === 0) setReady(true);
  }
  return (
    <>
      <View pointerEvents="none" style={{ width, height: (width * 380) / 640, overflow: "hidden" }}>
        {layers.map((layer) => (
          <LayerImage
            key={"index" in layer ? `${layer.name}-${layer.index}` : layer.name}
            layer={layer}
            clock={clock}
            unit={width / 640}
            ready={onLayerLoaded}
          />
        ))}
      </View>
      <Animated.View className="mt-4 w-full max-w-[432px] items-center px-6" style={contentStyle}>
        {children}
      </Animated.View>
    </>
  );
}
