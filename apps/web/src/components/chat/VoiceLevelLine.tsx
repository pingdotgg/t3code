import { useEffect, useRef } from "react";

import { useMediaQuery } from "~/hooks/useMediaQuery";
import { cn } from "~/lib/utils";

const BAR_WIDTH = 2;
const BAR_PITCH = 5;
const MIN_BAR_HEIGHT = 2;
const LEVEL_GAIN = 2.5;
const LEVEL_CURVE = 0.75;
// Fractions of the row over which bars fade in from the oldest end and out at the newest.
const OLD_EDGE_FADE = 0.28;
const NEW_EDGE_FADE = 0.06;

/**
 * One row of thin bars that scrolls the microphone level across its full width, in the
 * text color it inherits. Draws imperatively via `subscribe` (zero React re-renders per tick)
 * or whenever `revision` changes; the history lives with the recording, so a remounted row
 * shows the same bars.
 */
export function VoiceLevelLine(props: {
  /** Imperative level subscription that redraws the canvas without React re-renders. */
  subscribe?: ((listener: () => void) => () => void) | undefined;
  /** Optional fallback trigger for callers that pass an incrementing revision number. */
  revision?: number | undefined;
  history: Float32Array;
  /** Bars dissolve toward both ends, the older end more slowly, so a full-width row has no hard edge. */
  fadeEdges?: boolean;
  className?: string;
}) {
  const { subscribe, revision, history, fadeEdges = false } = props;
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const drawRef = useRef<(() => void) | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes imperatively to microphone levels and canvas size/theme changes
  useEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    // A pop-out window has its own pixel ratio and styles.
    const view = canvas?.ownerDocument.defaultView;
    if (!canvas || !context || !view) return;

    let width = canvas.clientWidth;
    let height = canvas.clientHeight;
    let color = view.getComputedStyle(canvas).color;

    const draw = () => {
      if (width <= 0 || height <= 0) {
        width = canvas.clientWidth;
        height = canvas.clientHeight;
        if (width <= 0 || height <= 0) return;
      }
      const scale = view.devicePixelRatio || 1;
      const targetWidth = Math.round(width * scale);
      const targetHeight = Math.round(height * scale);
      if (canvas.width !== targetWidth || canvas.height !== targetHeight) {
        canvas.width = targetWidth;
        canvas.height = targetHeight;
      }
      context.setTransform(scale, 0, 0, scale, 0, 0);
      context.clearRect(0, 0, width, height);
      context.fillStyle = color;
      const bars = Math.max(1, Math.floor((width + BAR_PITCH - BAR_WIDTH) / BAR_PITCH));
      // Ordinary speech sits low on the meter's scale, so the gain and curve lift it to fill the row.
      const lift = (level: number) => Math.min(1, Math.max(0, level) * LEVEL_GAIN) ** LEVEL_CURVE;
      const current = lift(history[history.length - 1] ?? 0);
      const historyOffset = history.length - bars;
      for (let bar = 0; bar < bars; bar++) {
        // Reduced motion holds every bar still and lets only its opacity follow the voice.
        const level = prefersReducedMotion ? 0.4 : lift(history[historyOffset + bar] ?? 0);
        const barHeight = Math.max(MIN_BAR_HEIGHT, level * height);
        const position = bars > 1 ? bar / (bars - 1) : 1;
        const edge = fadeEdges
          ? Math.min(1, position / OLD_EDGE_FADE, (1 - position) / NEW_EDGE_FADE)
          : 1;
        const voice = prefersReducedMotion ? 0.3 + current * 0.6 : 0.4 + level * 0.6;
        context.globalAlpha = voice * edge;
        context.fillRect(bar * BAR_PITCH, (height - barHeight) / 2, BAR_WIDTH, barHeight);
      }
    };

    drawRef.current = draw;
    draw();

    const resizeObserver =
      typeof view.ResizeObserver === "function"
        ? new view.ResizeObserver(() => {
            width = canvas.clientWidth;
            height = canvas.clientHeight;
            draw();
          })
        : null;
    resizeObserver?.observe(canvas);

    const themeObserver =
      typeof view.MutationObserver === "function"
        ? new view.MutationObserver(() => {
            color = view.getComputedStyle(canvas).color;
            draw();
          })
        : null;
    themeObserver?.observe(canvas.ownerDocument.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style", "data-theme"],
    });

    const unsubscribe = subscribe?.(draw);
    return () => {
      unsubscribe?.();
      resizeObserver?.disconnect();
      themeObserver?.disconnect();
      if (drawRef.current === draw) drawRef.current = null;
    };
  }, [prefersReducedMotion, history, fadeEdges, subscribe]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- redraws when a caller drives the canvas via revision
  useEffect(() => {
    if (revision !== undefined && revision >= 0) drawRef.current?.();
  }, [revision]);

  return <canvas ref={canvasRef} aria-hidden className={cn("block min-w-0", props.className)} />;
}
