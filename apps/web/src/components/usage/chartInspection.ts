/**
 * Where a key moves a chart's selected point. `undefined` leaves the key to the page, so Escape with
 * nothing selected still closes a dialog around the chart.
 */
export function stepSelection(
  key: string,
  selected: number | null,
  count: number,
  initial: number,
): number | null | undefined {
  if (count === 0) return undefined;
  const last = count - 1;
  const page = Math.max(1, Math.round(count / 10));
  const from = selected ?? Math.min(last, Math.max(0, initial));
  const move = (by: number) => (selected === null ? from : Math.min(last, Math.max(0, from + by)));
  switch (key) {
    case "ArrowLeft":
    case "ArrowDown":
      return move(-1);
    case "ArrowRight":
    case "ArrowUp":
      return move(1);
    case "PageDown":
      return move(-page);
    case "PageUp":
      return move(page);
    case "Home":
      return 0;
    case "End":
      return last;
    case "Escape":
      return selected === null ? undefined : null;
    default:
      return undefined;
  }
}

interface Size {
  readonly width: number;
  readonly height: number;
}

/**
 * Beside the anchor, on whichever side the measured tooltip fits, and never past the plot's edges.
 */
export function placeTooltip(
  anchor: { readonly x: number; readonly y: number },
  tooltip: Size,
  plot: Size,
  gap = 12,
): { readonly left: number; readonly top: number } {
  const left =
    anchor.x + gap + tooltip.width <= plot.width ? anchor.x + gap : anchor.x - gap - tooltip.width;
  const top =
    anchor.y + gap + tooltip.height <= plot.height
      ? anchor.y + gap
      : anchor.y - gap - tooltip.height;
  return {
    left: Math.min(Math.max(0, left), Math.max(0, plot.width - tooltip.width)),
    top: Math.min(Math.max(0, top), Math.max(0, plot.height - tooltip.height)),
  };
}
