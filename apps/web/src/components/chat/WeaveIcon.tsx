import { useEffect, useRef } from "react";
import { cn } from "~/lib/utils";

const TAU = Math.PI * 2;
const PERIOD_SECONDS = 2.4;
const RESTING_SECONDS = 1.8;
const FRAMES_PER_PERIOD = 30;
const FRAME_MS = (PERIOD_SECONDS * 1000) / FRAMES_PER_PERIOD;
const SIZE = 16;
const PAD = 4;

const cl = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);
const ss = (x: number) => {
  x = cl(x);
  return x * x * (3 - 2 * x);
};
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const win = (p: number, a: number, b: number, c: number, d: number) =>
  ss((p - a) / (b - a)) * (1 - ss((p - c) / (d - c)));

function pen(ctx: CanvasRenderingContext2D, s: number, dpr: number) {
  const glow = (a: number) => {
    ctx.shadowBlur = (0.05 + 0.13 * a) * s * dpr;
  };
  const sm = s < 40;
  const sn = (v: number) => (sm ? Math.round(v * s - 0.5) + 0.5 : v * s);
  const brk = (x: number, y0: number, y1: number, d: number, a: number, sl: number) => {
    a = cl(a);
    if (a < 0.004) return;
    ctx.globalAlpha = a;
    glow(a * 0.5);
    ctx.lineWidth = Math.max(0.034 * s, 1);
    ctx.beginPath();
    ctx.moveTo(sn(x + d * sl), sn(y0));
    ctx.lineTo(sn(x), sn(y0));
    ctx.lineTo(sn(x), sn(y1));
    ctx.lineTo(sn(x + d * sl), sn(y1));
    ctx.stroke();
  };
  return {
    dot(x: number, y: number, r: number, a: number) {
      a = cl(a);
      if (a < 0.004) return;
      ctx.globalAlpha = a;
      glow(a);
      ctx.beginPath();
      ctx.arc(x * s, y * s, Math.max(r * s, 0.7), 0, TAU);
      ctx.fill();
    },
    line(x1: number, y1: number, x2: number, y2: number, w: number, a: number) {
      a = cl(a);
      if (a < 0.004) return;
      ctx.globalAlpha = a;
      glow(a * 0.6);
      ctx.lineWidth = Math.max(w * s, 0.6);
      ctx.beginPath();
      ctx.moveTo(x1 * s, y1 * s);
      ctx.lineTo(x2 * s, y2 * s);
      ctx.stroke();
    },
    pair(xl: number, xr: number, y0: number, y1: number, a: number, sl: number) {
      brk(xl, y0, y1, 1, a, sl);
      brk(xr, y0, y1, -1, a, sl);
    },
  };
}

function weave(g: ReturnType<typeof pen>, t: number) {
  const P = [0.3, 0.5, 0.7] as const;
  const lo = 0.22;
  const hi = 0.78;
  const p = (t % PERIOD_SECONDS) / PERIOD_SECONDS;
  const fade = 1 - ss((p - 0.52) / 0.16);
  const out = 1 - ss((p - 0.86) / 0.12);
  g.pair(0.1, 0.9, 0.12, 0.88, 0.9, 0.07);
  for (let i = 0; i < 3; i++) {
    const h = cl((p - i * 0.05) / 0.26);
    const v = cl((p - 0.16 - i * 0.05) / 0.26);
    if (h > 0) g.line(lo, P[i]!, lerp(lo, hi, h), P[i]!, 0.026, 0.5 * fade);
    if (v > 0) g.line(P[i]!, lo, P[i]!, lerp(lo, hi, v), 0.026, 0.5 * fade);
  }
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      const hit = 0.16 + j * 0.05 + (0.26 * (P[i]! - lo)) / (hi - lo);
      g.dot(
        P[j]!,
        P[i]!,
        0.058 * (1 + 0.32 * win(p, hit, hit + 0.04, hit + 0.06, hit + 0.18)),
        ss((p - hit) / 0.04) * out,
      );
    }
  }
}

function draw(canvas: HTMLCanvasElement, t: number, color: string) {
  const ctx = canvas.getContext("2d");
  if (ctx === null) return;
  const dpr = Math.max(1, window.devicePixelRatio || 1);
  const width = SIZE + PAD * 2;
  const pixels = Math.round(width * dpr);
  if (canvas.width !== pixels) {
    canvas.width = pixels;
    canvas.height = pixels;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, width);
  ctx.translate(PAD, PAD);
  ctx.fillStyle = color;
  ctx.strokeStyle = color;
  ctx.shadowColor = color;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  weave(pen(ctx, SIZE, dpr), t);
}

/** A 3×3 bracketed matrix whose rows and columns weave across while the agent thinks. */
export function WeaveIcon({
  className,
  animate = false,
}: {
  className?: string;
  animate?: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- draws the canvas and runs its stepped animation timer while mounted
  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas === null) return;
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    if (!animate || reducedMotion.matches) {
      draw(canvas, RESTING_SECONDS, getComputedStyle(canvas).color);
      return;
    }
    // Stepped like the live-activity shimmer: a requestAnimationFrame loop repaints the
    // blurred canvas at the display rate and pegs the GPU on 120Hz screens.
    let timer: ReturnType<typeof setInterval> | undefined;
    let color = "";
    let colorCycle = -1;
    const tick = () => {
      if (document.visibilityState !== "visible") return;
      const step = Math.floor(performance.now() / FRAME_MS);
      const cycle = Math.floor(step / FRAMES_PER_PERIOD);
      // getComputedStyle forces a style recalc, so read the theme color once per cycle.
      if (cycle !== colorCycle) {
        color = getComputedStyle(canvas).color;
        colorCycle = cycle;
      }
      draw(canvas, (step * FRAME_MS) / 1000, color);
    };
    const observer = new IntersectionObserver(([entry]) => {
      const visible = entry?.isIntersecting ?? true;
      if (visible && timer === undefined) {
        tick();
        timer = setInterval(tick, FRAME_MS);
      } else if (!visible && timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    });
    observer.observe(canvas);
    return () => {
      clearInterval(timer);
      observer.disconnect();
    };
  }, [animate]);

  return (
    <span aria-hidden className={cn("relative block size-4 shrink-0", className)}>
      <canvas
        ref={canvasRef}
        className="absolute"
        style={{
          left: -PAD,
          top: -PAD,
          width: SIZE + PAD * 2,
          height: SIZE + PAD * 2,
        }}
      />
    </span>
  );
}
