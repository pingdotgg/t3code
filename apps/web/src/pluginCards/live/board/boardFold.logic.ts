import type { PluginBoardLane } from "@t3tools/contracts";

export const BOARD_LANE_VISIBILITY_THRESHOLD = 0.9;

export interface BoardFoldSides {
  readonly left: ReadonlyArray<PluginBoardLane>;
  readonly right: ReadonlyArray<PluginBoardLane>;
}

interface LaneVisibility {
  readonly lane: PluginBoardLane;
  readonly ratio: number;
  readonly center: number;
}

interface LaneBounds {
  readonly lane: PluginBoardLane;
  readonly left: number;
  readonly right: number;
}

export function boardFoldSides(
  lanes: ReadonlyArray<LaneVisibility>,
  viewportCenter: number,
): BoardFoldSides {
  const left: PluginBoardLane[] = [];
  const right: PluginBoardLane[] = [];
  for (const { lane, ratio, center } of lanes) {
    if (ratio < BOARD_LANE_VISIBILITY_THRESHOLD) {
      (center < viewportCenter ? left : right).push(lane);
    }
  }
  return { left, right };
}

export function boardFoldScrollTarget(
  bounds: ReadonlyArray<LaneBounds>,
  lane: PluginBoardLane,
  side: keyof BoardFoldSides,
  viewportWidth: number,
  maxScroll: number,
): number | null {
  const target = bounds.find((position) => position.lane === lane);
  if (target === undefined || target.right <= target.left || viewportWidth <= 0) return null;

  const measured = bounds.filter(({ left, right }) => right > left);
  const first =
    side === "left" ? target : measured.find(({ left }) => target.right - left <= viewportWidth);
  const last =
    side === "right"
      ? target
      : measured.findLast(({ right }) => right - target.left <= viewportWidth);
  if (first === undefined || last === undefined) return null;

  return Math.min(maxScroll, Math.max(0, (first.left + last.right - viewportWidth) / 2));
}
