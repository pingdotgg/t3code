export const MIN_BOARD_GAP = 160;

const TIDY_ROW_WIDTH = 3_200;
const CANVAS_EXTENT = 1_000_000;

export interface BoardPoint {
  readonly x: number;
  readonly y: number;
}

export interface BoardRect extends BoardPoint {
  readonly width: number;
  readonly height: number;
}

export interface LayoutBoard extends BoardRect {
  readonly id: string;
}

export interface SnapGuide {
  readonly orientation: "vertical" | "horizontal";
  readonly position: number;
  readonly start: number;
  readonly end: number;
}

export interface SnapResult extends BoardPoint {
  readonly guides: ReadonlyArray<SnapGuide>;
}

export interface BoardMove<Id extends string = string> extends BoardPoint {
  readonly id: Id;
}

const normalizeInt = (value: number): number => {
  const rounded = Math.round(value);
  return rounded === 0 ? 0 : rounded;
};

const clampCoordinate = (value: number): number =>
  Math.max(-CANVAS_EXTENT, Math.min(CANVAS_EXTENT, normalizeInt(value)));

export function rectsCollide(a: BoardRect, b: BoardRect, gap = MIN_BOARD_GAP): boolean {
  return (
    a.x < b.x + b.width + gap &&
    a.x + a.width + gap > b.x &&
    a.y < b.y + b.height + gap &&
    a.y + a.height + gap > b.y
  );
}

const collidesWithAny = (
  rect: BoardRect,
  others: ReadonlyArray<BoardRect>,
  gap: number,
): boolean => {
  for (const other of others) {
    if (rectsCollide(rect, other, gap)) return true;
  }
  return false;
};

const isBetterCandidate = (
  a: BoardPoint,
  aDistSq: number,
  b: BoardPoint,
  bDistSq: number,
  req: BoardPoint,
): boolean => {
  if (aDistSq !== bDistSq) return aDistSq < bDistSq;
  const aAbsY = Math.abs(a.y - req.y);
  const bAbsY = Math.abs(b.y - req.y);
  if (aAbsY !== bAbsY) return aAbsY < bAbsY;
  const aRight = a.x >= req.x ? 0 : 1;
  const bRight = b.x >= req.x ? 0 : 1;
  if (aRight !== bRight) return aRight < bRight;
  const aDown = a.y >= req.y ? 0 : 1;
  const bDown = b.y >= req.y ? 0 : 1;
  if (aDown !== bDown) return aDown < bDown;
  if (a.y !== b.y) return a.y < b.y;
  return a.x < b.x;
};

const sortedAxisCandidates = (values: Set<number>, origin: number): ReadonlyArray<number> => {
  const inBounds: Array<number> = [];
  for (const raw of values) {
    const value = normalizeInt(raw);
    if (value >= -CANVAS_EXTENT && value <= CANVAS_EXTENT) inBounds.push(value);
  }
  return inBounds.sort((a, b) => Math.abs(a - origin) - Math.abs(b - origin) || a - b);
};

export function resolveBoardPosition(
  requested: BoardRect,
  others: ReadonlyArray<BoardRect>,
  gap = MIN_BOARD_GAP,
): BoardPoint {
  const reqX = clampCoordinate(requested.x);
  const reqY = clampCoordinate(requested.y);
  const width = requested.width;
  const height = requested.height;
  if (!collidesWithAny({ x: reqX, y: reqY, width, height }, others, gap)) {
    return { x: reqX, y: reqY };
  }

  // Every optimal free coordinate lies on the requested line, an obstacle's gap boundary, or ±extent.
  const xSet = new Set<number>([reqX, -CANVAS_EXTENT, CANVAS_EXTENT]);
  const ySet = new Set<number>([reqY, -CANVAS_EXTENT, CANVAS_EXTENT]);
  for (const other of others) {
    xSet.add(other.x - width - gap);
    xSet.add(other.x + other.width + gap);
    ySet.add(other.y - height - gap);
    ySet.add(other.y + other.height + gap);
  }

  const xs = sortedAxisCandidates(xSet, reqX);
  const ys = sortedAxisCandidates(ySet, reqY);
  const req = { x: reqX, y: reqY };
  let best: BoardPoint | null = null;
  let bestDistSq = Number.POSITIVE_INFINITY;

  for (const x of xs) {
    const dx = x - reqX;
    const dx2 = dx * dx;
    if (dx2 > bestDistSq) break;
    for (const y of ys) {
      const dy = y - reqY;
      const distSq = dx2 + dy * dy;
      if (distSq > bestDistSq) break;
      const candidate = { x, y };
      if (best !== null && !isBetterCandidate(candidate, distSq, best, bestDistSq, req)) continue;
      if (!collidesWithAny({ x, y, width, height }, others, gap)) {
        best = candidate;
        bestDistSq = distSq;
      }
    }
  }

  return best ?? req;
}

interface AxisAlignment {
  readonly target: number;
  readonly line: number;
}

const axisAlignments = (
  size: number,
  otherStart: number,
  otherSize: number,
): ReadonlyArray<AxisAlignment> => {
  const otherEnd = otherStart + otherSize;
  const otherCenter = otherStart + otherSize / 2;
  return [
    { target: normalizeInt(otherStart), line: otherStart },
    { target: normalizeInt(otherEnd), line: otherEnd },
    { target: normalizeInt(otherStart - size), line: otherStart },
    { target: normalizeInt(otherEnd - size), line: otherEnd },
    { target: normalizeInt(otherCenter - size / 2), line: otherCenter },
  ];
};

const snapAxis = (
  origin: number,
  size: number,
  others: ReadonlyArray<BoardRect>,
  axis: "x" | "y",
  threshold: number,
): { readonly snapped: number; readonly matched: boolean } => {
  let bestTarget = origin;
  let bestDelta = Number.POSITIVE_INFINITY;
  for (const other of others) {
    const otherStart = axis === "x" ? other.x : other.y;
    const otherSize = axis === "x" ? other.width : other.height;
    for (const { target } of axisAlignments(size, otherStart, otherSize)) {
      if (target < -CANVAS_EXTENT || target > CANVAS_EXTENT) continue;
      const delta = Math.abs(target - origin);
      if (
        delta <= threshold &&
        (delta < bestDelta || (delta === bestDelta && target < bestTarget))
      ) {
        bestDelta = delta;
        bestTarget = target;
      }
    }
  }
  return { snapped: bestTarget, matched: bestDelta <= threshold };
};

const collectAxisGuides = (
  rect: BoardRect,
  others: ReadonlyArray<BoardRect>,
  axis: "x" | "y",
): ReadonlyArray<SnapGuide> => {
  const pos = axis === "x" ? rect.x : rect.y;
  const size = axis === "x" ? rect.width : rect.height;
  const spanStart = axis === "x" ? rect.y : rect.x;
  const spanEnd = spanStart + (axis === "x" ? rect.height : rect.width);
  const byLine = new Map<number, { start: number; end: number }>();

  const record = (line: number, otherSpanStart: number, otherSpanEnd: number) => {
    const existing = byLine.get(line);
    const start = Math.min(spanStart, otherSpanStart, existing?.start ?? Number.POSITIVE_INFINITY);
    const end = Math.max(spanEnd, otherSpanEnd, existing?.end ?? Number.NEGATIVE_INFINITY);
    byLine.set(line, { start, end });
  };

  for (const other of others) {
    const otherStart = axis === "x" ? other.x : other.y;
    const otherSize = axis === "x" ? other.width : other.height;
    const otherEnd = otherStart + otherSize;
    const otherSpanStart = axis === "x" ? other.y : other.x;
    const otherSpanEnd = otherSpanStart + (axis === "x" ? other.height : other.width);
    const bothEdgesMatch = pos === otherStart && pos + size === otherEnd;
    for (const [index, { target, line }] of axisAlignments(size, otherStart, otherSize).entries()) {
      if (target !== pos) continue;
      if (index === 4 && bothEdgesMatch) continue;
      record(line, otherSpanStart, otherSpanEnd);
    }
  }

  const orientation = axis === "x" ? "vertical" : "horizontal";
  return [...byLine.entries()]
    .sort(([a], [b]) => a - b)
    .map(([position, { start, end }]) => ({ orientation, position, start, end }));
};

export function snapBoardPosition(
  rect: BoardRect,
  others: ReadonlyArray<BoardRect>,
  threshold: number,
): SnapResult {
  const originX = clampCoordinate(rect.x);
  const originY = clampCoordinate(rect.y);
  if (others.length === 0 || threshold < 0) {
    return { x: originX, y: originY, guides: [] };
  }

  const xSnap = snapAxis(originX, rect.width, others, "x", threshold);
  const ySnap = snapAxis(originY, rect.height, others, "y", threshold);
  const snappedRect: BoardRect = {
    x: xSnap.snapped,
    y: ySnap.snapped,
    width: rect.width,
    height: rect.height,
  };
  const guides: Array<SnapGuide> = [];
  if (xSnap.matched) guides.push(...collectAxisGuides(snappedRect, others, "x"));
  if (ySnap.matched) guides.push(...collectAxisGuides(snappedRect, others, "y"));

  return { x: snappedRect.x, y: snappedRect.y, guides };
}

export function tidyBoardLayout<T extends LayoutBoard>(
  boards: ReadonlyArray<T>,
  options?: { readonly gap?: number; readonly maxRowWidth?: number },
): ReadonlyArray<BoardMove<T["id"]>> {
  const gap = options?.gap ?? MIN_BOARD_GAP;
  const maxRowWidth = options?.maxRowWidth ?? TIDY_ROW_WIDTH;
  if (boards.length === 0) return [];
  if (boards.length === 1) {
    const only = boards[0]!;
    return [{ id: only.id, x: clampCoordinate(only.x), y: clampCoordinate(only.y) }];
  }

  const byY = [...boards].sort((a, b) => a.y - b.y || a.x - b.x || a.id.localeCompare(b.id));
  const ordered: Array<T> = [];
  let band: Array<T> = [];
  let bandTop = byY[0]!.y;

  const flushBand = () => {
    band.sort((a, b) => a.x - b.x || a.y - b.y || a.id.localeCompare(b.id));
    ordered.push(...band);
    band = [];
  };

  for (const board of byY) {
    if (band.length > 0 && board.y - bandTop > gap) {
      flushBand();
      bandTop = board.y;
    }
    band.push(board);
  }
  flushBand();

  let cursorX = 0;
  let cursorY = 0;
  let rowHeight = 0;
  let rowCount = 0;
  const relative: Array<{ readonly id: T["id"]; readonly x: number; readonly y: number }> = [];

  for (const board of ordered) {
    if (rowCount > 0 && cursorX + gap + board.width > maxRowWidth) {
      cursorX = 0;
      cursorY += rowHeight + gap;
      rowHeight = 0;
      rowCount = 0;
    }
    const x = rowCount === 0 ? 0 : cursorX + gap;
    const y = cursorY;
    relative.push({ id: board.id, x, y });
    cursorX = x + board.width;
    rowHeight = Math.max(rowHeight, board.height);
    rowCount += 1;
  }

  const minX = Math.min(...boards.map((board) => board.x));
  const minY = Math.min(...boards.map((board) => board.y));
  const maxRelX = Math.max(...relative.map((item) => item.x));
  const maxRelY = Math.max(...relative.map((item) => item.y));
  const originX = Math.max(-CANVAS_EXTENT, Math.min(CANVAS_EXTENT - maxRelX, normalizeInt(minX)));
  const originY = Math.max(-CANVAS_EXTENT, Math.min(CANVAS_EXTENT - maxRelY, normalizeInt(minY)));

  return relative.map((item) => ({
    id: item.id,
    x: normalizeInt(originX + item.x),
    y: normalizeInt(originY + item.y),
  }));
}

export function planBoardMoves<T extends LayoutBoard>(
  boards: ReadonlyArray<T>,
  targets: ReadonlyArray<BoardMove<T["id"]>>,
  gap = MIN_BOARD_GAP,
): ReadonlyArray<BoardMove<T["id"]>> {
  const targetById = new Map<T["id"], BoardMove<T["id"]>>();
  for (const target of targets) targetById.set(target.id, target);

  const current = new Map<T["id"], BoardRect>();
  const remaining = new Set<T["id"]>();
  const targetRects: Array<BoardRect> = [];

  for (const board of boards) {
    current.set(board.id, { x: board.x, y: board.y, width: board.width, height: board.height });
    const target = targetById.get(board.id);
    if (target === undefined) continue;
    targetRects.push({ x: target.x, y: target.y, width: board.width, height: board.height });
    if (board.x !== target.x || board.y !== target.y) remaining.add(board.id);
  }

  if (remaining.size === 0) return [];

  const moves: Array<BoardMove<T["id"]>> = [];
  const staged = new Set<T["id"]>();

  while (remaining.size > 0) {
    let movedDirectly = false;
    for (const id of remaining) {
      const rect = current.get(id)!;
      const target = targetById.get(id)!;
      const candidate: BoardRect = {
        x: target.x,
        y: target.y,
        width: rect.width,
        height: rect.height,
      };
      let blocked = false;
      for (const [otherId, otherRect] of current) {
        if (otherId !== id && rectsCollide(candidate, otherRect, gap)) {
          blocked = true;
          break;
        }
      }
      if (!blocked) {
        moves.push({ id, x: target.x, y: target.y });
        current.set(id, candidate);
        remaining.delete(id);
        movedDirectly = true;
        break;
      }
    }

    if (movedDirectly) continue;

    let toStage: T["id"] | null = null;
    for (const id of remaining) {
      if (!staged.has(id)) {
        toStage = id;
        break;
      }
    }
    if (toStage === null) break;

    const rect = current.get(toStage)!;
    const obstacles: Array<BoardRect> = [...targetRects];
    for (const [otherId, otherRect] of current) {
      if (otherId !== toStage) obstacles.push(otherRect);
    }
    const maxBottom = Math.max(...obstacles.map((item) => item.y + item.height));
    const minTop = Math.min(...obstacles.map((item) => item.y));
    const preferredY =
      maxBottom + gap <= CANVAS_EXTENT ? maxBottom + gap : minTop - rect.height - gap;
    const stagePoint = resolveBoardPosition(
      { x: rect.x, y: preferredY, width: rect.width, height: rect.height },
      obstacles,
      gap,
    );
    moves.push({ id: toStage, x: stagePoint.x, y: stagePoint.y });
    current.set(toStage, {
      x: stagePoint.x,
      y: stagePoint.y,
      width: rect.width,
      height: rect.height,
    });
    staged.add(toStage);
  }

  return moves;
}
