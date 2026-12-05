export type SplitPaneSide = "left" | "right";
export type SplitCollapsedSide = SplitPaneSide | null;

export const SPLIT_PANE_SIDES: readonly [SplitPaneSide, SplitPaneSide] = ["left", "right"];

export const oppositeSplitSide = (side: SplitPaneSide): SplitPaneSide =>
  side === "left" ? "right" : "left";

export interface SplitWidths {
  readonly left: number;
  readonly right: number;
}

export interface ResolveSplitWidthsInput extends SplitWidths {
  readonly containerWidth: number;
  readonly dividerWidth: number;
  readonly minPaneWidth: number;
  readonly defaultLeftWidth: number;
  readonly defaultRightWidth: number;
  readonly collapsed?: SplitCollapsedSide | undefined;
  readonly collapsedRailWidth?: number | undefined;
}

export interface SplitDragInput extends SplitWidths {
  readonly deltaX: number;
  readonly minPaneWidth: number;
  readonly collapsed: SplitCollapsedSide;
}

const finiteOr = (value: number | undefined, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

const clamp = (value: number, min: number, max: number): number =>
  Math.max(min, Math.min(max, value));

/** One base width key (per thread) yields one persisted width per pane. */
export function splitPaneStorageKey(baseKey: string, side: SplitPaneSide): string {
  return `${baseKey}:${side}`;
}

/**
 * Scales the two saved widths to the available row while keeping their ratio.
 * Saved pixels are the user's preference; the derived widths keep panes filled
 * when the window or the sibling chat column changes size.
 */
export function resolveSplitWidths(input: ResolveSplitWidthsInput): SplitWidths {
  const min = Math.max(0, finiteOr(input.minPaneWidth, 0));
  const divider = Math.max(0, finiteOr(input.dividerWidth, 0));
  const fallbackContainer =
    finiteOr(input.defaultLeftWidth, min) + finiteOr(input.defaultRightWidth, min) + divider;
  const container = finiteOr(input.containerWidth, fallbackContainer);
  const available = Math.max(0, container - divider);
  if (available === 0) return { left: 0, right: 0 };

  const leftRequest = Math.max(min, finiteOr(input.left, finiteOr(input.defaultLeftWidth, min)));
  const rightRequest = Math.max(min, finiteOr(input.right, finiteOr(input.defaultRightWidth, min)));

  if (available < min * 2) {
    const left = Math.floor(available / 2);
    return { left, right: available - left };
  }

  const requestSum = leftRequest + rightRequest;
  const ratio = requestSum > 0 ? leftRequest / requestSum : 0.5;
  const left = Math.round(clamp(available * ratio, min, available - min));
  return { left, right: available - left };
}

/** A collapsed pane keeps a slim rail with its expand control instead of zero width. */
export function resolveVisibleSplitWidths(input: ResolveSplitWidthsInput): SplitWidths {
  const widths = resolveSplitWidths(input);
  if (input.collapsed == null) return widths;

  const total = widths.left + widths.right;
  const min = Math.max(0, finiteOr(input.minPaneWidth, 0));
  const requestedRail = Math.max(0, finiteOr(input.collapsedRailWidth, 32));
  const rail = clamp(requestedRail, 0, Math.max(0, total - min));
  return input.collapsed === "left"
    ? { left: rail, right: total - rail }
    : { left: total - rail, right: rail };
}

/** Moves the divider to `leftWidth`, giving the rest of the row to the right pane. */
export function clampDividerPosition(
  leftWidth: number,
  totalWidth: number,
  minPaneWidth: number,
): SplitWidths {
  const total = Math.max(0, finiteOr(totalWidth, 0));
  const min = Math.max(0, finiteOr(minPaneWidth, 0));
  if (total < min * 2) {
    const left = Math.floor(total / 2);
    return { left, right: total - left };
  }
  const left = Math.round(clamp(finiteOr(leftWidth, min), min, total - min));
  return { left, right: total - left };
}

/** Dragging right grows the left pane and shrinks the right one by the same amount. */
export function applySplitDrag(input: SplitDragInput): SplitWidths {
  if (input.collapsed !== null || !Number.isFinite(input.deltaX)) {
    return { left: input.left, right: input.right };
  }
  return clampDividerPosition(input.left + input.deltaX, input.left + input.right, input.minPaneWidth);
}

export function toggleSplitCollapse(
  current: SplitCollapsedSide,
  side: SplitPaneSide,
): SplitCollapsedSide {
  return current === side ? null : side;
}
