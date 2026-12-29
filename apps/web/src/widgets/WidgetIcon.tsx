import type { T3Status, T3Tone } from "@t3tools/shared/mcpAppHostApi";

import { cn } from "~/lib/utils";
import type { WidgetPin } from "./widgetPinsStore";

export const TONE_DOT: Record<T3Tone, string> = {
  info: "bg-info",
  success: "bg-success",
  warning: "bg-warning",
  error: "bg-destructive",
};
const TONE_RING: Record<T3Tone, string> = {
  info: "text-info",
  success: "text-success",
  warning: "text-warning",
  error: "text-destructive",
};

export function WidgetIcon({ pin }: { readonly pin: WidgetPin }) {
  if (pin.icon !== undefined) {
    return <img src={pin.icon} alt="" draggable={false} className="size-4 shrink-0 rounded-xs" />;
  }
  return (
    <span aria-hidden className="shrink-0 text-3xs font-semibold tracking-tight">
      {pin.name
        .split(/[-_\s]+/)
        .map((word) => word[0])
        .join("")
        .slice(0, 2)
        .toUpperCase()}
    </span>
  );
}

/** Drawn along the icon button's own border. */
export function WidgetProgress({ status }: { readonly status: T3Status | undefined }) {
  if (status?.progress === undefined) return null;
  return (
    <svg
      viewBox="0 0 28 28"
      fill="none"
      aria-hidden
      className={cn(
        "pointer-events-none absolute -inset-px size-7 stroke-2",
        TONE_RING[status.tone ?? "info"],
      )}
    >
      <rect
        x="1"
        y="1"
        width="26"
        height="26"
        rx="6"
        pathLength={1}
        strokeDasharray={1}
        strokeDashoffset={1 - status.progress}
        strokeLinecap="round"
        className="stroke-current motion-safe:transition-[stroke-dashoffset] motion-safe:duration-500 motion-safe:ease-out"
      />
    </svg>
  );
}
