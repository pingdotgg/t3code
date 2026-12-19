import {
  projectVoiceRibbon,
  type VoiceInputPhase,
  type VoiceRibbonPoint,
} from "@t3tools/client-runtime/voice-input";
import { useEffect, useRef } from "react";

import { useMediaQuery } from "~/hooks/useMediaQuery";
import { observeResize } from "~/lib/observeResize";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { cn } from "~/lib/utils";

function strokeRibbon(
  context: CanvasRenderingContext2D,
  points: readonly VoiceRibbonPoint[],
  color: string,
  opacity: number,
  lineWidth: number,
) {
  const first = points[0];
  if (!first || opacity <= 0) return;
  context.strokeStyle = color;
  context.globalAlpha = opacity;
  context.lineWidth = lineWidth;
  context.lineCap = "round";
  context.lineJoin = "round";
  context.beginPath();
  context.moveTo(first.x, first.y);
  for (let i = 1; i < points.length - 1; i++) {
    const cur = points[i]!;
    const next = points[i + 1]!;
    context.quadraticCurveTo(cur.x, cur.y, (cur.x + next.x) / 2, (cur.y + next.y) / 2);
  }
  const last = points[points.length - 1]!;
  context.lineTo(last.x, last.y);
  context.stroke();
}

export function VoiceLevelLine(props: {
  subscribe?: ((listener: () => void) => () => void) | undefined;
  history: Float32Array;
  phase?: VoiceInputPhase;
  compact?: boolean;
  className?: string;
}) {
  const { subscribe, history, phase = "recording", compact } = props;
  const reduced = useMediaQuery("(prefers-reduced-motion: reduce)");
  const view = useOwnerWindow();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- draw the mutable history on audio, size and theme changes outside React
  useEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    if (!canvas || !context) return;
    const preparing = phase === "preparing";
    const processing = phase === "transcribing" || phase === "post-processing";
    const resolveAccent = (fallback: string) => {
      const rootStyle = view.getComputedStyle(canvas.ownerDocument.documentElement);
      const themePrimary = rootStyle.getPropertyValue("--primary").trim();
      return themePrimary || fallback;
    };
    let primaryColor = view.getComputedStyle(canvas).color;
    let accentColor = resolveAccent(primaryColor);
    let wavePhase = 0;

    const draw = () => {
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
      const ribbon = projectVoiceRibbon(history, width, height, wavePhase, {
        reducedMotion: reduced,
        processing,
        preparing,
        compact: Boolean(compact),
      });
      strokeRibbon(
        context,
        ribbon.secondary,
        accentColor,
        ribbon.secondaryOpacity,
        compact ? 1.2 : 1.45,
      );
      strokeRibbon(
        context,
        ribbon.primary,
        primaryColor,
        ribbon.primaryOpacity,
        compact ? 1.35 : 1.65,
      );
      context.globalAlpha = 1;
    };

    const onSample = () => {
      if (phase === "recording" && !reduced) {
        const live = history[history.length - 1] ?? 0;
        if (live > 0.03) {
          wavePhase += 0.06 + live * 0.36;
        }
      }
      draw();
    };

    draw();
    const unobserve = observeResize(canvas, draw);
    const theme = new MutationObserver(() => {
      const nextPrimary = view.getComputedStyle(canvas).color;
      const nextAccent = resolveAccent(nextPrimary);
      if (primaryColor === nextPrimary && accentColor === nextAccent) return;
      primaryColor = nextPrimary;
      accentColor = nextAccent;
      draw();
    });
    theme.observe(canvas.ownerDocument.documentElement, {
      attributes: true,
      attributeFilter: ["class", "data-theme-id"],
    });
    const unsubscribe = subscribe?.(onSample);
    return () => {
      unsubscribe?.();
      unobserve();
      theme.disconnect();
    };
  }, [compact, history, phase, reduced, subscribe, view]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden
      className={cn(
        "block min-w-0",
        phase === "preparing"
          ? "text-muted-foreground motion-safe:animate-pulse"
          : phase === "transcribing" || phase === "post-processing"
            ? "text-primary"
            : "text-foreground",
        props.className,
      )}
    />
  );
}
