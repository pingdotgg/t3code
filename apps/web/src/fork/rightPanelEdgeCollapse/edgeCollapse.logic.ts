/** What releasing the right panel's resize drag does at the current pointer position. */
export type EdgeCollapseIntent = "resize" | "close-panel" | "maximize-panel";

export interface EdgeCollapseInput {
  /** The intent of the previous frame; a held intent uses the wider exit band. */
  readonly previous: EdgeCollapseIntent;
  /** The panel width the pointer asks for, before clamping. */
  readonly rawWidth: number;
  readonly minWidth: number;
  readonly maxWidth: number;
  /** The row the panel shares with the chat column. */
  readonly containerWidth: number;
}

// The left sidebar collapses past 75% of its minimum (SIDEBAR_COLLAPSE_DRAG_RATIO), so a
// zone enters at the last quarter of the span past a bound, capped for wide spans.
const ENTER_FRACTION = 0.25;
const ENTER_MAX_PX = 90;
// Leaving a held zone takes this much more travel, so a pointer at the boundary does not flicker.
const HYSTERESIS_PX = 30;

/** `distance` is how far the pointer is from the edge; `span` is the travel between the bound and the edge. */
function withinEdgeZone(distance: number, span: number, held: boolean): boolean {
  if (span <= 0) return false;
  const enter = Math.min(ENTER_MAX_PX, Math.floor(span * ENTER_FRACTION));
  const limit = held ? Math.min(span - 1, enter + HYSTERESIS_PX) : enter;
  return distance <= limit;
}

export function resolveEdgeCollapseIntent(input: EdgeCollapseInput): EdgeCollapseIntent {
  const { previous, rawWidth, minWidth, maxWidth, containerWidth } = input;
  // Dragging right shrinks the panel toward the window's right edge.
  if (withinEdgeZone(rawWidth, minWidth, previous === "close-panel")) return "close-panel";
  // Dragging left grows the panel until the chat column left of it is nearly gone.
  const leftSpan = Math.max(0, containerWidth - maxWidth);
  const remainingChat = containerWidth - rawWidth;
  if (withinEdgeZone(remainingChat, leftSpan, previous === "maximize-panel")) {
    return "maximize-panel";
  }
  return "resize";
}
