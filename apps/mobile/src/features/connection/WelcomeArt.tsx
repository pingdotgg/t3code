import { useRef } from "react";
import { View, type ImageSourcePropType } from "react-native";
import Animated, {
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";
import { duration, layers, motion } from "./welcomeMotion";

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

export function WelcomeArt({ width }: { width: number }) {
  const reduced = useReducedMotion();
  const clock = useSharedValue(reduced ? duration : 0);
  const waiting = useRef(layers.length);
  function ready() {
    if (--waiting.current === 0 && !reduced) {
      clock.set(withTiming(duration, { duration, easing: Easing.linear }));
    }
  }
  return (
    <View pointerEvents="none" style={{ width, height: (width * 380) / 640, overflow: "hidden" }}>
      {layers.map((layer) => (
        <LayerImage
          key={"index" in layer ? `${layer.name}-${layer.index}` : layer.name}
          layer={layer}
          clock={clock}
          unit={width / 640}
          ready={ready}
        />
      ))}
    </View>
  );
}
