import { useEffect, useRef, useState, type ReactNode } from "react";
import { Image, View, type ViewRef } from "nitro-ui-renderer";
import {
  contentOpacity,
  duration,
  layers,
  maxLoadWait,
  motion,
} from "@t3tools/client-runtime/welcome-motion";
import horizon from "../../../../mobile/assets/welcome-motion/horizon.jpg";
import orbits from "../../../../mobile/assets/welcome-motion/orbits.png";
import mark from "../../../../mobile/assets/welcome-motion/mark.png";
import light from "../../../../mobile/assets/welcome-motion/light.png";
import trail from "../../../../mobile/assets/welcome-motion/trail.png";
import spark from "../../../../mobile/assets/welcome-motion/spark.png";
import lightHorizon from "../../../../mobile/assets/welcome-motion/light/horizon.jpg";
import lightOrbits from "../../../../mobile/assets/welcome-motion/light/orbits.png";
import lightMark from "../../../../mobile/assets/welcome-motion/light/mark.png";
import lightLight from "../../../../mobile/assets/welcome-motion/light/light.png";
import lightTrail from "../../../../mobile/assets/welcome-motion/light/trail.png";
import lightSpark from "../../../../mobile/assets/welcome-motion/light/spark.png";
import welcome from "../../../../mobile/assets/welcome.jpg";

type Scheme = "light" | "dark";
const sources = {
  dark: { horizon, orbits, mark, light, trail, spark },
  light: {
    horizon: lightHorizon,
    orbits: lightOrbits,
    mark: lightMark,
    light: lightLight,
    trail: lightTrail,
    spark: lightSpark,
  },
};
async function loadLayers(scheme: Scheme) {
  const art = sources[scheme];
  const [horizon, orbits, mark, light, trail, spark] = await Promise.all(
    [art.horizon, art.orbits, art.mark, art.light, art.trail, art.spark].map((source) =>
      source.loadImage(),
    ),
  );
  return { horizon, orbits, mark, light, trail, spark };
}

type Images = Awaited<ReturnType<typeof loadLayers>>;

// The shared motion keeps the mark opaque from frame 0 for apps/mobile's launch splash. There is
// no splash here, so the mark fades in with the rest of the artwork.
function markFade(ms: number) {
  const t = Math.min(1, Math.max(0, (ms - 135) / 550));
  return t * t * (3 - 2 * t);
}

export function WelcomeIntro({
  width,
  scheme,
  children,
}: {
  width: number;
  scheme: Scheme;
  children: ReactNode;
}) {
  const [images, setImages] = useState<Images | null>();
  const content = useRef<ViewRef>(null);
  const refs = useRef<(ViewRef | null)[]>([]);
  const start = useRef<number | undefined>(undefined);
  const unit = width / 640;
  useEffect(() => {
    let active = true;
    const timeout = setTimeout(() => finish(null), maxLoadWait);
    function finish(result: Images | null) {
      if (!active) return;
      active = false;
      clearTimeout(timeout);
      setImages(result);
    }
    void loadLayers(scheme).then(finish, () => finish(null));
    return () => {
      active = false;
      clearTimeout(timeout);
    };
  }, [scheme]);
  useEffect(() => {
    if (!images || !unit) return;
    let id = 0;
    function tick() {
      const now = performance.now();
      start.current ??= now;
      const elapsed = Math.min(now - start.current, duration);
      if (content.current) content.current.opacity = contentOpacity(elapsed);
      layers.forEach((layer, index) => {
        const view = refs.current[index];
        if (!view) return;
        const frame = motion(layer, elapsed);
        view.setTranslation(frame.x * unit, frame.y * unit, 0);
        view.setScale(frame.scaleX, frame.scaleY, 1);
        view.setRotation((frame.rotation * 180) / Math.PI);
        view.opacity = layer.name === "mark" ? markFade(elapsed) : frame.opacity;
      });
      if (elapsed < duration) id = requestAnimationFrame(tick);
    }
    // The full-screen sheet slides in over Chats before its artwork is visible.
    const entry = setTimeout(tick, start.current === undefined ? 530 : 0);
    return () => {
      clearTimeout(entry);
      cancelAnimationFrame(id);
    };
  }, [images, unit]);
  return (
    <>
      <View layout={{ width, height: 380 * unit, overflow: "hidden" }}>
        {/* The still is dark artwork; the light screen shows its text alone. */}
        {images === null && scheme === "dark" ? (
          <Image image={welcome} resizeMode="contain" layout={{ width, height: 380 * unit }} />
        ) : null}
        {images &&
          layers.map((layer, index) => (
            <View
              key={"index" in layer ? `${layer.name}-${layer.index}` : layer.name}
              ref={(node) => {
                refs.current[index] = node;
              }}
              style={{ opacity: 0 }}
              layout={{
                position: "absolute",
                left: 0,
                top: 0,
                width: layer.width * unit,
                height: layer.height * unit,
              }}
            >
              <Image
                image={images[layer.name]}
                resizeMode="stretch"
                layout={{ width: "100%", height: "100%" }}
              />
            </View>
          ))}
      </View>
      <View
        ref={content}
        style={{ opacity: images === null ? 1 : 0 }}
        layout={{
          width: "100%",
          maxWidth: 432,
          marginTop: 16,
          alignItems: "center",
          paddingLeft: 24,
          paddingRight: 24,
        }}
      >
        {children}
      </View>
    </>
  );
}
