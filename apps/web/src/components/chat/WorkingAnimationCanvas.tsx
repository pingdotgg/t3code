import { type CSSProperties, useEffect, useRef } from "react";
import { cn } from "~/lib/utils";

type CanvasAnimationVariant = "sphere" | "helix";

const SPHERE_POINT_COUNT = 84;
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));
const SPHERE_POINTS: ReadonlyArray<readonly [number, number, number]> = Array.from(
  { length: SPHERE_POINT_COUNT },
  (_, index) => {
    const y = 1 - (index / (SPHERE_POINT_COUNT - 1)) * 2;
    const radius = Math.sqrt(Math.max(0, 1 - y * y));
    const theta = GOLDEN_ANGLE * index;
    return [Math.cos(theta) * radius, y, Math.sin(theta) * radius] as const;
  },
);

const FRAME_INTERVAL_MS = 80;

function drawParticleSphere(
  ctx: CanvasRenderingContext2D,
  size: number,
  color: string,
  phase: number,
) {
  const half = size / 2;
  const radius = size * 0.36;
  const tilt = 0.38 + Math.sin(phase * 0.5) * 0.12;
  const cosA = Math.cos(phase);
  const sinA = Math.sin(phase);
  const cosT = Math.cos(tilt);
  const sinT = Math.sin(tilt);

  const projected = SPHERE_POINTS.map(([x, y, z]) => {
    const x1 = x * cosA - z * sinA;
    const z1 = x * sinA + z * cosA;
    const y2 = y * cosT - z1 * sinT;
    const z2 = y * sinT + z1 * cosT;
    return [x1, y2, z2] as const;
  }).toSorted((a, b) => a[2] - b[2]);

  ctx.fillStyle = color;
  for (const [x, y, z] of projected) {
    const persp = 1.9 / (2.55 - z * 0.65);
    const depth = (z + 1) / 2;
    ctx.globalAlpha = 0.14 + Math.pow(depth, 1.35) * 0.86;
    const dotRadius = Math.max(0.45, size * (0.011 + depth * 0.018));
    ctx.beginPath();
    ctx.arc(half + x * radius * persp, half + y * radius * persp, dotRadius, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
}

function drawSpiralWave(ctx: CanvasRenderingContext2D, size: number, color: string, phase: number) {
  const half = size / 2;
  const count = 12;
  const span = size * 0.76;
  const startX = (size - span) / 2;
  const amplitude = size * 0.24;

  ctx.fillStyle = color;
  for (let i = 0; i < count; i++) {
    const x = startX + (i / (count - 1)) * span;
    const angle = phase + i * 0.55;
    for (const offset of [0, Math.PI]) {
      const y = half + Math.sin(angle + offset) * amplitude;
      const depth = (Math.cos(angle + offset) + 1) / 2;
      ctx.globalAlpha = 0.2 + depth * 0.8;
      const dotRadius = Math.max(0.65, size * (0.02 + depth * 0.022));
      ctx.beginPath();
      ctx.arc(x, y, dotRadius, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.globalAlpha = 1;
}

export function WorkingAnimationCanvas({
  variant,
  sizePx,
  color,
  colorClass,
  className,
}: {
  variant: CanvasAnimationVariant;
  sizePx: number;
  color: string | undefined;
  colorClass: string | undefined;
  className?: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives a visibility-paused 12fps canvas animation for the 3D particle sphere and spiral wave
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const ownerWindow = canvas.ownerDocument.defaultView ?? window;
    const dpr = Math.min(2, ownerWindow.devicePixelRatio || 1);
    const backingSize = Math.max(1, Math.round(sizePx * dpr));
    canvas.width = backingSize;
    canvas.height = backingSize;

    const reducedMotion = ownerWindow.matchMedia("(prefers-reduced-motion: reduce)");
    let intersecting = true;
    let phase = 0.7;
    let timerId: number | null = null;

    const renderFrame = () => {
      const resolvedColor = color || ownerWindow.getComputedStyle(canvas).color || "#3b82f6";
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, sizePx, sizePx);
      if (variant === "sphere") {
        drawParticleSphere(ctx, sizePx, resolvedColor, phase);
      } else {
        drawSpiralWave(ctx, sizePx, resolvedColor, phase);
      }
    };

    const stopLoop = () => {
      if (timerId !== null) {
        ownerWindow.clearInterval(timerId);
        timerId = null;
      }
    };

    const syncLoop = () => {
      const shouldRun =
        intersecting &&
        canvas.ownerDocument.visibilityState === "visible" &&
        !reducedMotion.matches;
      if (shouldRun && timerId === null) {
        timerId = ownerWindow.setInterval(() => {
          phase = (phase + (variant === "sphere" ? 0.1 : 0.2)) % (Math.PI * 4);
          renderFrame();
        }, FRAME_INTERVAL_MS);
      } else if (!shouldRun) {
        stopLoop();
      }
    };

    renderFrame();

    const observer =
      typeof IntersectionObserver !== "undefined"
        ? new IntersectionObserver((entries) => {
            const entry = entries.at(-1);
            if (!entry) return;
            intersecting = entry.isIntersecting;
            syncLoop();
          })
        : null;
    observer?.observe(canvas);
    reducedMotion.addEventListener("change", syncLoop);
    canvas.ownerDocument.addEventListener("visibilitychange", syncLoop);
    syncLoop();

    return () => {
      stopLoop();
      observer?.disconnect();
      reducedMotion.removeEventListener("change", syncLoop);
      canvas.ownerDocument.removeEventListener("visibilitychange", syncLoop);
    };
  }, [variant, sizePx, color]);

  const mergedStyle: CSSProperties = {
    width: sizePx,
    height: sizePx,
    ...(color ? { color } : {}),
  };

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      style={mergedStyle}
      className={cn("block shrink-0", colorClass, className)}
    />
  );
}
