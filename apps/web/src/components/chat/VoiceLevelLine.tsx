import { useEffect, useRef } from "react";

import { useMediaQuery } from "~/hooks/useMediaQuery";
import { cn } from "~/lib/utils";

const BAR_WIDTH = 2;
const BAR_PITCH = 5;
const MIN_BAR_HEIGHT = 2;
const LEVEL_GAIN = 2.5;
const LEVEL_CURVE = 0.75;
// More than any editor shows at once, so a resize never runs out of history.
const HISTORY = 512;

/**
 * One row of thin bars that scrolls the microphone level across its full width, in the
 * text color it inherits. It draws only when a level arrives, never on a timer.
 */
export function VoiceLevelLine(props: { level: number; className?: string }) {
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const historyRef = useRef(Array<number>(HISTORY).fill(0));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- draws each microphone level on the canvas as it arrives
  useEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    if (!canvas || !context) return;
    const history = historyRef.current;
    history.copyWithin(0, 1);
    // Ordinary speech sits low on the meter's scale, so the gain and curve lift it to fill the row.
    history[HISTORY - 1] = Math.min(1, Math.max(0, props.level) * LEVEL_GAIN) ** LEVEL_CURVE;
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    const scale = window.devicePixelRatio || 1;
    if (
      canvas.width !== Math.round(width * scale) ||
      canvas.height !== Math.round(height * scale)
    ) {
      canvas.width = Math.round(width * scale);
      canvas.height = Math.round(height * scale);
    }
    context.setTransform(scale, 0, 0, scale, 0, 0);
    context.clearRect(0, 0, width, height);
    context.fillStyle = getComputedStyle(canvas).color;
    const bars = Math.max(1, Math.floor((width + BAR_PITCH - BAR_WIDTH) / BAR_PITCH));
    const current = history[HISTORY - 1] ?? 0;
    for (let bar = 0; bar < bars; bar++) {
      // Reduced motion holds every bar still and lets only its opacity follow the voice.
      const level = prefersReducedMotion ? 0.4 : (history[HISTORY - bars + bar] ?? 0);
      const barHeight = Math.max(MIN_BAR_HEIGHT, level * height);
      context.globalAlpha = prefersReducedMotion ? 0.3 + current * 0.6 : 0.35 + level * 0.6;
      context.beginPath();
      context.roundRect(bar * BAR_PITCH, (height - barHeight) / 2, BAR_WIDTH, barHeight, 1);
      context.fill();
    }
  }, [prefersReducedMotion, props.level]);

  return <canvas ref={canvasRef} aria-hidden className={cn("block min-w-0", props.className)} />;
}
