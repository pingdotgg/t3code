import { useLayoutEffect, useRef, useState } from "react";

import { observeResize } from "~/lib/observeResize";
import { placeTooltip, stepSelection } from "./chartInspection";

interface Pointed {
  readonly index: number;
  readonly x: number;
  readonly y: number;
}

interface Press {
  readonly index: number;
  readonly previous: number | null;
  moved: boolean;
}

/**
 * One way to read a chart point by point: hover with a mouse or pen, click or tap to keep a point,
 * drag a finger along it, or step with the keyboard. A kept point stays after the pointer leaves.
 * The plot is a slider over the points, so screen readers hear each one as it is selected.
 */
export function useChartInspection({
  count,
  initial,
  indexAt,
  positionOf,
}: {
  readonly count: number;
  /** The point the keyboard starts from. */
  readonly initial: number;
  /** The point at a fraction of the plot's width. */
  readonly indexAt: (fraction: number) => number;
  /** Where a point sits, as a fraction of the plot's width. */
  readonly positionOf: (index: number) => number;
}) {
  const plotRef = useRef<HTMLDivElement | null>(null);
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);
  const [hover, setHover] = useState<Pointed | null>(null);
  const [kept, setKept] = useState<number | null>(null);
  const press = useRef<Press | null>(null);
  const pointerType = useRef("mouse");

  const clamp = (index: number | null | undefined) =>
    index === null || index === undefined || count === 0 ? null : Math.min(count - 1, index);
  const selected = clamp(kept);
  const hovered = hover === null ? null : clamp(hover.index);
  const active = hovered ?? selected;
  const anchorX = hover?.x ?? null;
  const anchorY = hover?.y ?? 0;
  const activeAt = active === null ? null : positionOf(active);

  const pointAt = (event: { clientX: number; clientY: number }): Pointed | null => {
    const plot = plotRef.current;
    if (plot === null || count === 0) return null;
    const bounds = plot.getBoundingClientRect();
    if (bounds.width === 0) return null;
    const x = Math.min(bounds.width, Math.max(0, event.clientX - bounds.left));
    const y = Math.min(bounds.height, Math.max(0, event.clientY - bounds.top));
    return { index: clamp(indexAt(x / bounds.width)) ?? 0, x, y };
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the tooltip and places it through plot CSS variables before paint, and again when either resizes
  useLayoutEffect(() => {
    const plot = plotRef.current;
    const tooltip = tooltipRef.current;
    if (activeAt === null || plot === null || tooltip === null) return;
    const place = () => {
      const width = plot.clientWidth;
      const { left, top } = placeTooltip(
        { x: anchorX ?? activeAt * width, y: anchorY },
        { width: tooltip.offsetWidth, height: tooltip.offsetHeight },
        { width, height: plot.clientHeight },
      );
      plot.style.setProperty("--usage-tooltip-left", `${left}px`);
      plot.style.setProperty("--usage-tooltip-top", `${top}px`);
    };
    place();
    return observeResize([plot, tooltip], place);
  }, [activeAt, anchorX, anchorY]);

  const attachPlot = (plot: HTMLDivElement | null) => {
    plotRef.current = plot;
    if (plot === null) return;
    return observeResize(plot, () => setWidth(plot.clientWidth));
  };

  const plotProps = {
    ref: attachPlot,
    tabIndex: 0,
    role: "slider",
    "aria-orientation": "horizontal",
    "aria-valuemin": 0,
    "aria-valuemax": Math.max(0, count - 1),
    "aria-valuenow": selected ?? Math.min(Math.max(0, count - 1), Math.max(0, initial)),
    // The usage page's Escape shortcut leaves the kept point to be let go first.
    "data-chart-kept": selected === null ? undefined : "",
    onPointerDown: (event: React.PointerEvent<HTMLDivElement>) => {
      if (!event.isPrimary) return;
      pointerType.current = event.pointerType;
      if (event.pointerType !== "touch") return;
      const point = pointAt(event);
      if (point === null) return;
      press.current = { index: point.index, previous: selected, moved: false };
      setHover(null);
      setKept(point.index);
    },
    onPointerMove: (event: React.PointerEvent<HTMLDivElement>) => {
      const point = pointAt(event);
      if (point === null) return;
      if (event.pointerType !== "touch") {
        setHover(point);
        return;
      }
      if (!event.isPrimary) return;
      const current = press.current;
      if (current === null) return;
      if (point.index !== current.index) current.moved = true;
      setKept(point.index);
    },
    onPointerUp: (event: React.PointerEvent<HTMLDivElement>) => {
      if (!event.isPrimary) return;
      const current = press.current;
      press.current = null;
      // Tapping the kept point again lets it go.
      if (
        event.pointerType === "touch" &&
        current &&
        current.previous === current.index &&
        !current.moved
      )
        setKept(null);
    },
    onPointerCancel: (event: React.PointerEvent<HTMLDivElement>) => {
      if (!event.isPrimary) return;
      if (press.current) setKept(press.current.previous);
      press.current = null;
    },
    onPointerLeave: (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.pointerType !== "touch") setHover(null);
    },
    onClick: (event: React.MouseEvent<HTMLDivElement>) => {
      if (pointerType.current === "touch" || event.detail === 0) return;
      const point = pointAt(event);
      if (point === null) return;
      setKept(selected === point.index ? null : point.index);
    },
    onKeyDown: (event: React.KeyboardEvent<HTMLDivElement>) => {
      const next = stepSelection(event.key, selected, count, initial);
      if (next === undefined) return;
      event.preventDefault();
      if (event.key === "Escape") event.stopPropagation();
      setHover(null);
      setKept(next);
    },
  } as const;

  /** `width` is the plot's, for drawing that follows the selection without measuring. */
  return { tooltipRef, active, selected, hovered, width, plotProps };
}
