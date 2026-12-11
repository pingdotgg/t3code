import { cn } from "~/lib/utils";
import { observeVisibleAnimation } from "~/lib/visibleAnimation";

const TAU = Math.PI * 2;
// Keep in sync with the weave-icon-animate utility in index.css.
const PERIOD_SECONDS = 2.4;
const FRAMES = 30;
const RESTING_FRAME = 22;
const SIZE = 16;
const PAD = 4;
const BOX = SIZE + PAD * 2;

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

function drawStrip(dpr: number): string {
  const frame = Math.round(BOX * dpr);
  const canvas = document.createElement("canvas");
  canvas.width = frame * FRAMES;
  canvas.height = frame;
  const ctx = canvas.getContext("2d");
  if (ctx === null) return "";
  ctx.fillStyle = "#000";
  ctx.strokeStyle = "#000";
  ctx.shadowColor = "#000";
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  for (let k = 0; k < FRAMES; k++) {
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, k * frame, 0);
    ctx.beginPath();
    ctx.rect(0, 0, BOX, BOX);
    ctx.clip();
    ctx.translate(PAD, PAD);
    weave(pen(ctx, SIZE, dpr), (k * PERIOD_SECONDS) / FRAMES);
    ctx.restore();
  }
  return canvas.toDataURL();
}

const strips = new Map<number, string>();

function weaveStrip(): string {
  const dpr = Math.max(1, window.devicePixelRatio || 1);
  let strip = strips.get(dpr);
  if (strip === undefined) {
    strip = drawStrip(dpr);
    strips.set(dpr, strip);
  }
  return strip;
}

/**
 * A 3×3 bracketed matrix whose rows and columns weave across while the agent thinks.
 * The frames are drawn once into a mask strip that a stepped CSS transform slides through,
 * so the animation runs on the compositor instead of repainting a canvas every frame.
 */
export function WeaveIcon({
  className,
  animate = false,
}: {
  className?: string;
  animate?: boolean;
}) {
  return (
    <span aria-hidden className={cn("relative block size-4 shrink-0", className)}>
      <span
        className="absolute overflow-hidden"
        style={{ left: -PAD, top: -PAD, width: BOX, height: BOX }}
      >
        <span
          ref={animate ? observeVisibleAnimation : undefined}
          className={cn("block h-full bg-current", animate && "weave-icon-animate")}
          style={{
            width: BOX * FRAMES,
            maskImage: `url(${weaveStrip()})`,
            maskSize: "100% 100%",
            transform: `translateX(${(-100 * RESTING_FRAME) / FRAMES}%)`,
          }}
        />
      </span>
    </span>
  );
}
