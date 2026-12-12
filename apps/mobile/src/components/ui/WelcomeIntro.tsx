import { useEffect, useRef, useState, type ComponentRef, type ReactNode } from "react";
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
  splashLift,
} from "@t3tools/client-runtime/welcome-motion";

import { releaseLaunchSplashForWelcome, useLaunchSplashHidden } from "../../lib/launch-splash";
import { useControlTheme } from "./useControlTheme";

type Sources = Record<(typeof layers)[number]["name"], ImageSourcePropType>;
const sources = {
  dark: {
    horizon: require("../../../assets/welcome-motion/horizon.jpg"),
    orbits: require("../../../assets/welcome-motion/orbits.png"),
    mark: require("../../../assets/welcome-motion/mark.png"),
    light: require("../../../assets/welcome-motion/light.png"),
    trail: require("../../../assets/welcome-motion/trail.png"),
    spark: require("../../../assets/welcome-motion/spark.png"),
  },
  light: {
    horizon: require("../../../assets/welcome-motion/light/horizon.jpg"),
    orbits: require("../../../assets/welcome-motion/light/orbits.png"),
    mark: require("../../../assets/welcome-motion/light/mark.png"),
    light: require("../../../assets/welcome-motion/light/light.png"),
    trail: require("../../../assets/welcome-motion/light/trail.png"),
    spark: require("../../../assets/welcome-motion/light/spark.png"),
  },
} satisfies Record<"light" | "dark", Sources>;

function LayerImage({
  layer,
  source,
  clock,
  unit,
  ready,
}: {
  layer: (typeof layers)[number];
  source: ImageSourcePropType;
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
      source={source}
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
  const art = useRef<ComponentRef<typeof View>>(null);
  // Where the iOS launch splash drew frame 0: full window width, centred in the window.
  const fromSplash = useSharedValue<{ x: number; y: number; scale: number } | null>(null);
  const artStyle = useAnimatedStyle(() => {
    const from = fromSplash.get();
    // Drawing before frame 0 is placed would show the art in its slot, then jump.
    if (!from) return { opacity: 0 };
    const lift = splashLift(clock.get());
    return {
      opacity: 1,
      transform: [
        { translateX: from.x * lift },
        { translateY: from.y * lift },
        { scale: 1 + (from.scale - 1) * lift },
      ],
    };
  });
  const contentStyle = useAnimatedStyle(() => ({ opacity: contentOpacity(clock.get()) }));
  const splashHidden = useLaunchSplashHidden();
  const [placed, setPlaced] = useState(false);
  const { colorScheme } = useControlTheme();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Hand off from the native splash once frame 0 is drawn, then start the native clock; the timer keeps missing artwork from holding sign-in.
  useEffect(() => {
    if (!ready) {
      const timeout = setTimeout(() => setReady(true), maxLoadWait);
      return () => clearTimeout(timeout);
    }
    if (!placed) return;
    releaseLaunchSplashForWelcome();
    if (splashHidden && !reduced) {
      clock.set(withTiming(duration, { duration, easing: Easing.linear }));
    }
  }, [clock, placed, ready, reduced, splashHidden]);
  function onLayerLoaded() {
    if (--waiting.current === 0) setReady(true);
  }
  function onArtLayout() {
    art.current?.measureInWindow((x, y, w, h) => {
      // The window frame includes the current lift; undo it to find the slot.
      const from = fromSplash.get();
      const lift = from ? splashLift(clock.get()) : 0;
      const scale = 1 + ((from?.scale ?? 1) - 1) * lift;
      if (w > 0) {
        fromSplash.set({
          x: window.width / 2 - (x + w / 2 - (from?.x ?? 0) * lift),
          y: window.height / 2 - (y + h / 2 - (from?.y ?? 0) * lift),
          scale: window.width / (w / scale),
        });
      }
      setPlaced(true);
    });
  }
  return (
    <>
      <Animated.View
        ref={art}
        onLayout={onArtLayout}
        pointerEvents="none"
        style={[{ width, height: (width * 380) / 640, overflow: "hidden" }, artStyle]}
      >
        {layers.map((layer) => (
          <LayerImage
            key={"index" in layer ? `${layer.name}-${layer.index}` : layer.name}
            layer={layer}
            source={sources[colorScheme][layer.name]}
            clock={clock}
            unit={width / 640}
            ready={onLayerLoaded}
          />
        ))}
      </Animated.View>
      <Animated.View className="mt-4 w-full max-w-[432px] items-center px-6" style={contentStyle}>
        {children}
      </Animated.View>
    </>
  );
}
