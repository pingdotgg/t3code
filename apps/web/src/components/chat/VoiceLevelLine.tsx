import { useEffect, useRef } from "react";

import { useMediaQuery } from "~/hooks/useMediaQuery";
import { cn } from "~/lib/utils";

const BAR_WIDTH = 2;
const BAR_PITCH = 5;
const MIN_BAR_HEIGHT = 2;
const LEVEL_GAIN = 2.5;
const LEVEL_CURVE = 0.75;

/**
 * One row of thin bars that scrolls the microphone level across its full width, in the
 * text color it inherits. It draws `history` (newest last) when `level` changes, never on a
 * timer; the history lives with the recording, so a remounted row shows the same bars.
 */
export function VoiceLevelLine(props: {
  level: number;
  history: Float32Array;
  className?: string;
}) {
  const { level: newestLevel, history } = props;
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- draws each microphone level on the canvas as it arrives
  useEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    // A pop-out window has its own pixel ratio and styles.
    const view = canvas?.ownerDocument.defaultView;
    if (!canvas || !context || !view) return;
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    const scale = view.devicePixelRatio || 1;
    if (
      canvas.width !== Math.round(width * scale) ||
      canvas.height !== Math.round(height * scale)
    ) {
      canvas.width = Math.round(width * scale);
      canvas.height = Math.round(height * scale);
    }
    context.setTransform(scale, 0, 0, scale, 0, 0);
    context.clearRect(0, 0, width, height);
    context.fillStyle = view.getComputedStyle(canvas).color;
    const bars = Math.max(1, Math.floor((width + BAR_PITCH - BAR_WIDTH) / BAR_PITCH));
    // Ordinary speech sits low on the meter's scale, so the gain and curve lift it to fill the row.
    const lift = (level: number) => Math.min(1, Math.max(0, level) * LEVEL_GAIN) ** LEVEL_CURVE;
    // `history` is mutated in place, so the newest level is what tells this effect to redraw.
    const current = lift(newestLevel);
    for (let bar = 0; bar < bars; bar++) {
      // Reduced motion holds every bar still and lets only its opacity follow the voice.
      const level = prefersReducedMotion ? 0.4 : lift(history[history.length - bars + bar] ?? 0);
      const barHeight = Math.max(MIN_BAR_HEIGHT, level * height);
      context.globalAlpha = prefersReducedMotion ? 0.3 + current * 0.6 : 0.35 + level * 0.6;
      context.beginPath();
      context.roundRect(bar * BAR_PITCH, (height - barHeight) / 2, BAR_WIDTH, barHeight, 1);
      context.fill();
    }
  }, [prefersReducedMotion, history, newestLevel]);

  return <canvas ref={canvasRef} aria-hidden className={cn("block min-w-0", props.className)} />;
}
