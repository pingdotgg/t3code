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
// The microphone meter reports about 20 levels a second; the slide between them adapts to the
// measured spacing, kept within these bounds so one late or bunched level cannot stall or race it.
const DEFAULT_LEVEL_INTERVAL_MS = 50;
const MIN_LEVEL_INTERVAL_MS = 16;
const MAX_LEVEL_INTERVAL_MS = 200;
const LEVEL_INTERVAL_SMOOTHING = 0.2;
// 60 fps already slides smoothly; high-refresh displays skip frames rather than pay to draw them.
// Draws keep a 60 fps schedule, and a frame up to the jitter allowance early still counts as on time.
const DRAW_INTERVAL_MS = 1000 / 60;
const DRAW_JITTER_MS = 2;

// Ordinary speech sits low on the meter's scale, so the gain and curve lift it to fill the row.
const lift = (level: number) => Math.min(1, Math.max(0, level) * LEVEL_GAIN) ** LEVEL_CURVE;
const barCount = (width: number) =>
  Math.max(1, Math.floor((width + BAR_PITCH - BAR_WIDTH) / BAR_PITCH));

/**
 * One row of thin bars that scrolls the microphone level across its full width, in the text color
 * it inherits. While `live`, each new `revision` slides the row one bar over the following
 * animation frames, then stops. The history lives with the recording, so a remounted row shows the
 * same bars.
 */
export function VoiceLevelLine(props: {
  /** Changes whenever `history`, which is mutated in place, gains a level. */
  revision: number;
  history: Float32Array;
  /** False once capture stops: the row settles where it is instead of sliding toward later levels. */
  live: boolean;
  /** Bars dissolve toward both ends, the older end more slowly, so a full-width row has no hard edge. */
  fadeEdges?: boolean;
  className?: string;
}) {
  const { revision, history, live, fadeEdges = false } = props;
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const scroll = useRef({
    lastRevision: revision,
    arrivedAt: Number.NEGATIVE_INFINITY,
    slideFrom: Number.NEGATIVE_INFINITY,
    interval: DEFAULT_LEVEL_INTERVAL_MS,
    nextDrawAt: Number.NEGATIVE_INFINITY,
    frame: 0,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- animates the canvas toward each microphone level as it arrives
  useEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    // A pop-out window has its own pixel ratio, styles and frame clock.
    const view = canvas?.ownerDocument.defaultView;
    if (!canvas || !context || !view || revision < 0) return;
    const state = scroll.current;

    const now = view.performance.now();
    if (revision !== state.lastRevision) {
      const gap = now - state.arrivedAt;
      if (Number.isFinite(gap)) {
        const clamped = Math.min(MAX_LEVEL_INTERVAL_MS, Math.max(MIN_LEVEL_INTERVAL_MS, gap));
        state.interval += (clamped - state.interval) * LEVEL_INTERVAL_SMOOTHING;
      }
      state.lastRevision = revision;
      state.arrivedAt = now;
      // A row of silent dots looks the same one bar over, so it holds still instead of sliding.
      const height = canvas.clientHeight;
      const visible = history.subarray(-(barCount(canvas.clientWidth) + 1));
      const silent = visible.every((level) => lift(level) * height <= MIN_BAR_HEIGHT);
      state.slideFrom = silent ? Number.NEGATIVE_INFINITY : now;
    }
    // Stopping capture records one last silent level; the row settles rather than sliding to it.
    if (!live) state.slideFrom = Number.NEGATIVE_INFINITY;
    const color = view.getComputedStyle(canvas).color;

    const draw = (time: number) => {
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
      context.fillStyle = color;
      const bars = barCount(width);
      const span = Math.max(1, (bars - 1) * BAR_PITCH);
      // Reduced motion holds every bar still; otherwise the row starts one bar to the right when a
      // level lands and slides left until the next one, so consecutive frames line up exactly.
      const progress = prefersReducedMotion
        ? 1
        : Math.min(1, Math.max(0, (time - state.slideFrom) / state.interval));
      const offset = (1 - progress) * BAR_PITCH;
      const current = lift(history[history.length - 1] ?? 0);
      // One extra bar past the oldest slot fills the gap that opens on the left while sliding.
      const drawn = prefersReducedMotion ? bars : bars + 1;
      for (let age = 0; age < drawn; age++) {
        const sample = history[history.length - 1 - age] ?? 0;
        // Whole device pixels: a 2px bar straddling two pixels dims and blurs, which shimmers as it slides.
        const x = Math.round(((bars - 1 - age) * BAR_PITCH + offset) * scale) / scale;
        const level = prefersReducedMotion ? 0.4 : lift(sample);
        const barHeight = Math.max(MIN_BAR_HEIGHT, level * height);
        const position = bars > 1 ? Math.min(1, Math.max(0, x / span)) : 1;
        const edge = fadeEdges
          ? Math.min(1, position / OLD_EDGE_FADE, (1 - position) / NEW_EDGE_FADE)
          : 1;
        const voice = prefersReducedMotion ? 0.3 + current * 0.6 : 0.4 + level * 0.6;
        context.globalAlpha = voice * edge;
        context.beginPath();
        context.roundRect(x, (height - barHeight) / 2, BAR_WIDTH, barHeight, 1);
        context.fill();
      }
      return progress >= 1;
    };

    view.cancelAnimationFrame(state.frame);
    const tick = (time: number) => {
      if (time < state.nextDrawAt - DRAW_JITTER_MS) {
        state.frame = view.requestAnimationFrame(tick);
        return;
      }
      // Step from the previous deadline so early frames cannot add up to more than 60 fps, but
      // never schedule behind the current frame, so a pause does not bunch up draws.
      state.nextDrawAt = Math.max(
        state.nextDrawAt + DRAW_INTERVAL_MS,
        time + DRAW_INTERVAL_MS - DRAW_JITTER_MS,
      );
      state.frame = draw(time) ? 0 : view.requestAnimationFrame(tick);
    };
    // Later draws wait for a frame to keep the display's rhythm; the first is immediate so a
    // remounted row never shows empty.
    if (Number.isFinite(state.nextDrawAt)) state.frame = view.requestAnimationFrame(tick);
    else tick(now);
    return () => {
      view.cancelAnimationFrame(state.frame);
      state.frame = 0;
    };
  }, [prefersReducedMotion, history, revision, live, fadeEdges]);

  return <canvas ref={canvasRef} aria-hidden className={cn("block min-w-0", props.className)} />;
}
