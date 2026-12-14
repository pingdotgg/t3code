import { Image, type ImageRef } from "expo-image";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentRef,
  type ReactNode,
} from "react";
import { useWindowDimensions, View } from "react-native";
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

import { useLaunchSplashHidden } from "../../lib/launch-splash";
import { useControlTheme } from "./useControlTheme";

type Scheme = "light" | "dark";
type LayerName = (typeof layers)[number]["name"];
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
} satisfies Record<Scheme, Record<LayerName, number>>;

const decoded: Partial<Record<Scheme, Record<LayerName, ImageRef>>> = {};

/**
 * Decodes the artwork before Welcome opens over the launch splash. A decoded image draws in the
 * frame its view mounts; a source loads a few frames later, which shows as a blank flash.
 */
export async function preloadWelcomeArt(scheme: Scheme) {
  if (decoded[scheme]) return;
  const names = Object.keys(sources[scheme]) as LayerName[];
  const refs = await Promise.all(names.map((name) => Image.loadAsync(sources[scheme][name])));
  decoded[scheme] = Object.fromEntries(names.map((name, i) => [name, refs[i]])) as Record<
    LayerName,
    ImageRef
  >;
}

const AnimatedImage = Animated.createAnimatedComponent(Image);

function LayerImage({
  layer,
  scheme,
  clock,
  unit,
  ready,
}: {
  layer: (typeof layers)[number];
  scheme: Scheme;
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
    <AnimatedImage
      accessible={false}
      source={decoded[scheme]?.[layer.name] ?? sources[scheme][layer.name]}
      contentFit="fill"
      // Frame 0 scales the art up to the splash; a source decoded at slot size would blur.
      allowDownscaling={false}
      transition={null}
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

type Placement = { x: number; y: number; scale: number };

/**
 * Moves the art from where the iOS launch splash drew frame 0 into its slot. It mounts once the
 * slot is measured, so its first style is already the splash placement. The scale only shrinks
 * towards 1: a scale below 1 anywhere above the images makes iOS draw them soft.
 */
function SplashLift({
  from,
  clock,
  children,
}: {
  from: Placement;
  clock: SharedValue<number>;
  children: ReactNode;
}) {
  const style = useAnimatedStyle(() => {
    const lift = splashLift(clock.get());
    return {
      transform: [
        { translateX: from.x * lift },
        { translateY: from.y * lift },
        { scale: 1 + (from.scale - 1) * lift },
      ],
    };
  });
  return <Animated.View style={[{ flex: 1, overflow: "hidden" }, style]}>{children}</Animated.View>;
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
  const { colorScheme } = useControlTheme();
  const waiting = useRef(layers.length);
  const [ready, setReady] = useState(() => decoded[colorScheme] !== undefined);
  const art = useRef<ComponentRef<typeof View>>(null);
  // Where the iOS launch splash drew frame 0: full window width, centred in the window.
  const [fromSplash, setFromSplash] = useState<Placement | null>(null);
  const contentStyle = useAnimatedStyle(() => ({ opacity: contentOpacity(clock.get()) }));
  const splashHidden = useLaunchSplashHidden();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Measure the slot before the first paint so Welcome's first frame sits exactly on the launch splash.
  useLayoutEffect(() => {
    // Insets can change while the modal presents (iPhone Duo moves its status bar), which resizes
    // the slot; the splash does not move, so measure again until the lift starts.
    if (reduced || width <= 0 || clock.get() > 0) return;
    art.current?.measureInWindow((x, y, w, h) => {
      if (w <= 0) return;
      setFromSplash({
        x: window.width / 2 - (x + w / 2),
        y: window.height / 2 - (y + h / 2),
        scale: window.width / w,
      });
    });
  }, [clock, reduced, width, window.height, window.width]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Start the native clock once frame 0 is drawn and the splash is gone; the timer keeps missing artwork from holding sign-in.
  useEffect(() => {
    if (!ready) {
      const timeout = setTimeout(() => setReady(true), maxLoadWait);
      return () => clearTimeout(timeout);
    }
    if (fromSplash && splashHidden && !reduced) {
      clock.set(withTiming(duration, { duration, easing: Easing.linear }));
    }
  }, [clock, fromSplash, ready, reduced, splashHidden]);

  function onLayerLoaded() {
    if (--waiting.current === 0) setReady(true);
  }

  const artLayers = layers.map((layer) => (
    <LayerImage
      key={"index" in layer ? `${layer.name}-${layer.index}` : layer.name}
      layer={layer}
      scheme={colorScheme}
      clock={clock}
      unit={width / 640}
      ready={onLayerLoaded}
    />
  ));
  return (
    <>
      {/* Measured untransformed: measureInWindow reports transformed bounds. */}
      <View ref={art} pointerEvents="none" style={{ width, height: (width * 380) / 640 }}>
        {reduced ? (
          <View style={{ flex: 1, overflow: "hidden" }}>{artLayers}</View>
        ) : fromSplash ? (
          // A new placement remounts the lift so its first style is that placement.
          <SplashLift
            key={`${fromSplash.x}:${fromSplash.y}:${fromSplash.scale}`}
            from={fromSplash}
            clock={clock}
          >
            {artLayers}
          </SplashLift>
        ) : null}
      </View>
      <Animated.View className="mt-4 w-full max-w-[432px] items-center px-6" style={contentStyle}>
        {children}
      </Animated.View>
    </>
  );
}
