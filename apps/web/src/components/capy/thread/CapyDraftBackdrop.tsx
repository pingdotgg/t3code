import type { CSSProperties } from "react";

import { cn } from "~/lib/utils";

// Three hues from the theme's primary, so every theme gets its own art.
const HUE_A = "var(--primary)";
const HUE_B = "color-mix(in oklch, var(--primary), #e0607e 55%)";
const HUE_C = "color-mix(in oklch, var(--primary), #f2b443 45%)";

function tint(color: string, percent: number) {
  return `color-mix(in srgb, ${color} ${percent}%, transparent)`;
}

const WASH_STYLE: CSSProperties = {
  backgroundImage: [
    `radial-gradient(60% 60% at 18% 6%, ${tint(HUE_A, 30)}, transparent 72%)`,
    `radial-gradient(55% 55% at 80% 2%, ${tint(HUE_B, 26)}, transparent 72%)`,
    `radial-gradient(50% 45% at 52% 34%, ${tint(HUE_C, 16)}, transparent 76%)`,
  ].join(", "),
};

/** One halftone screen: a dot grid whose dots appear only where the mask lets them. */
function screenStyle(radius: number, color: string, mask: string): CSSProperties {
  return {
    backgroundImage: `radial-gradient(circle at center, ${color} ${radius}px, transparent ${radius + 0.5}px)`,
    backgroundSize: "5px 5px",
    maskImage: mask,
    WebkitMaskImage: mask,
  };
}

// Each blob is three screens on one grid, larger dots toward its core, so the dots grow into
// it like a printed halftone.
const BLOBS = [
  { id: "a", color: HUE_A, x: 20, y: 4, w: 46, h: 52 },
  { id: "b", color: HUE_B, x: 78, y: 0, w: 42, h: 46 },
  { id: "c", color: HUE_C, x: 52, y: 30, w: 30, h: 26 },
] as const;

const DOT_STEPS = [
  { id: "1", radius: 0.7, scale: 1, alpha: 55 },
  { id: "2", radius: 1.15, scale: 0.62, alpha: 70 },
  { id: "3", radius: 1.65, scale: 0.34, alpha: 80 },
] as const;

const SCREENS: ReadonlyArray<{ id: string; style: CSSProperties }> = BLOBS.flatMap((blob) =>
  DOT_STEPS.map((step) => ({
    id: `${blob.id}${step.id}`,
    style: screenStyle(
      step.radius,
      tint(blob.color, step.alpha),
      `radial-gradient(${blob.w * step.scale}% ${blob.h * step.scale}% at ${blob.x}% ${blob.y}%, black 35%, transparent 100%)`,
    ),
  })),
);

// A faint screen across the whole top, so the space between blobs still reads as print.
const BASE_SCREEN = screenStyle(
  0.55,
  tint(HUE_A, 40),
  "linear-gradient(to bottom, black 0%, transparent 62%)",
);

const FADE_STYLE: CSSProperties = {
  backgroundImage:
    "linear-gradient(to bottom, transparent 0%, color-mix(in srgb, var(--background) 30%, transparent) 38%, var(--background) 86%)",
};

/**
 * The new-thread pane's artwork: a theme-tinted halftone over a soft wash, fading into the
 * panel toward the bottom. Static gradients only, so it paints once and never animates.
 */
export function CapyDraftBackdrop({ className }: { className?: string }) {
  return (
    <div
      aria-hidden
      data-capy-draft-backdrop
      className={cn("pointer-events-none absolute inset-0 overflow-hidden", className)}
    >
      <div className="absolute inset-0" style={WASH_STYLE} />
      <div className="absolute inset-0 opacity-55 dark:opacity-80" style={BASE_SCREEN} />
      {SCREENS.map((screen) => (
        <div
          key={screen.id}
          className="absolute inset-0 opacity-55 dark:opacity-80"
          style={screen.style}
        />
      ))}
      <div className="absolute inset-0" style={FADE_STYLE} />
    </div>
  );
}
