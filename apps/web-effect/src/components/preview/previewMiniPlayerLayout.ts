// Ported from apps/web's previewMiniPlayerLayout.ts; keep the two in step.

export interface PreviewMiniPlayerPosition {
  readonly x: number;
  readonly y: number;
}

export interface PreviewMiniPlayerSize {
  readonly width: number;
  readonly height: number;
}

export type PreviewMiniPlayerResizeDirection =
  | "north"
  | "south"
  | "east"
  | "west"
  | "northeast"
  | "northwest"
  | "southeast"
  | "southwest";

export const PREVIEW_MINI_PLAYER_EDGE_GAP = 12;
const PREVIEW_MINI_PLAYER_DEFAULT_BOX = { width: 320, height: 320 } as const;
export const PREVIEW_MINI_PLAYER_MIN_SIZE = { width: 240, height: 150 } as const;

/** The frame's corner radius, as the player's `rounded-xl`. */
const PREVIEW_MINI_PLAYER_CORNER_RADIUS = 12;

/** A device screen's size and turn, as the device stream reports it. */
interface DeviceScreenSize {
  readonly width: number;
  readonly height: number;
  readonly orientation: string;
}

/** A device's screen shape, or a phone's typical one before the stream reports it. */
export function resolveDeviceMiniPlayerSourceSize(
  platform: "ios" | "android",
  screen: DeviceScreenSize | null,
): PreviewMiniPlayerSize {
  if (!screen) {
    const width = 1_000;
    return { width, height: width / (platform === "ios" ? 9 / 19.5 : 9 / 20) };
  }
  const landscape =
    screen.orientation === "landscape_left" || screen.orientation === "landscape_right";
  const long = Math.max(screen.width, screen.height);
  const short = Math.min(screen.width, screen.height);
  return landscape ? { width: long, height: short } : { width: short, height: long };
}

/** Android frames include black corner wedges; clip at a matching radius. iOS streams rectangles and
 * retains the frame radius. */
export function resolveDeviceMiniPlayerCornerRadius(
  platform: "ios" | "android",
  player: PreviewMiniPlayerSize,
): number {
  if (platform !== "android") return PREVIEW_MINI_PLAYER_CORNER_RADIUS;
  return Math.max(
    PREVIEW_MINI_PLAYER_CORNER_RADIUS,
    Math.round(Math.min(player.width, player.height) * 0.14),
  );
}

export interface PreviewMiniPlayerFrame extends PreviewMiniPlayerPosition, PreviewMiniPlayerSize {}

export interface PreviewMiniPlayerSourceSize extends PreviewMiniPlayerSize {
  /** Height of the control bar the frame holds below the picture, in CSS pixels. */
  readonly barHeight?: number;
}

interface HorizontalSpan {
  readonly left: number;
  readonly right: number;
}

export interface PreviewMiniPlayerObstacles {
  readonly composer: (HorizontalSpan & { readonly height: number }) | null;
  readonly detailsCard: (HorizontalSpan & { readonly bottom: number }) | null;
}

const NO_PREVIEW_MINI_PLAYER_OBSTACLES: PreviewMiniPlayerObstacles = {
  composer: null,
  detailsCard: null,
};

const spanOf = (x: number, width: number): HorizontalSpan => ({ left: x, right: x + width });

const spansOverlap = (a: HorizontalSpan, b: HorizontalSpan) => a.left < b.right && a.right > b.left;

function floorFor(
  span: HorizontalSpan,
  container: PreviewMiniPlayerSize,
  obstacles: PreviewMiniPlayerObstacles,
): number {
  const { composer } = obstacles;
  return composer && spansOverlap(span, composer)
    ? container.height - Math.max(0, composer.height)
    : container.height;
}

function ceilingFor(span: HorizontalSpan, obstacles: PreviewMiniPlayerObstacles): number {
  const { detailsCard } = obstacles;
  return detailsCard && spansOverlap(span, detailsCard) ? Math.max(0, detailsCard.bottom) : 0;
}

const availableArea = (
  container: PreviewMiniPlayerSize,
  obstacles: PreviewMiniPlayerObstacles,
  span: HorizontalSpan | null,
): PreviewMiniPlayerSize => ({
  width: container.width - PREVIEW_MINI_PLAYER_EDGE_GAP * 2,
  height:
    (span
      ? floorFor(span, container, obstacles) - ceilingFor(span, obstacles)
      : container.height - Math.max(0, obstacles.composer?.height ?? 0)) -
    PREVIEW_MINI_PLAYER_EDGE_GAP * 2,
});

const widthForPictureHeight = (height: number, source: PreviewMiniPlayerSize) =>
  (height * source.width) / source.height;

// The minimum and default sizes are the picture's, so the control bar does not make a player narrower.
const minimumPreviewMiniPlayerWidth = (source: PreviewMiniPlayerSize) =>
  widthForPictureHeight(PREVIEW_MINI_PLAYER_MIN_SIZE.height, source);

function fitPreviewMiniPlayerWidth(
  desiredWidth: number,
  source: PreviewMiniPlayerSourceSize,
  max: PreviewMiniPlayerSize,
  minimumWidth = minimumPreviewMiniPlayerWidth(source),
): PreviewMiniPlayerSize {
  const barHeight = source.barHeight ?? 0;
  // Short of height, the bar narrows the player only while its controls still fit. Below that the
  // picture gives up height instead, with space beside it.
  const maxWidthForHeight = Math.max(
    widthForPictureHeight(max.height - barHeight, source),
    Math.min(widthForPictureHeight(max.height, source), PREVIEW_MINI_PLAYER_MIN_SIZE.width),
  );
  const width = Math.min(
    Math.max(desiredWidth, minimumWidth),
    Math.max(1, max.width),
    Math.max(1, maxWidthForHeight),
  );
  const pictureHeight = (width * source.height) / source.width;
  return {
    width: Math.round(width),
    height: Math.round(Math.min(pictureHeight + barHeight, Math.max(pictureHeight, max.height))),
  };
}

function defaultPreviewMiniPlayerWidth(source: PreviewMiniPlayerSize): number {
  return Math.min(
    PREVIEW_MINI_PLAYER_DEFAULT_BOX.width,
    widthForPictureHeight(PREVIEW_MINI_PLAYER_DEFAULT_BOX.height, source),
  );
}

const clampToContainer = (
  position: PreviewMiniPlayerPosition,
  container: PreviewMiniPlayerSize,
  player: PreviewMiniPlayerSize,
  minimumX = PREVIEW_MINI_PLAYER_EDGE_GAP,
): PreviewMiniPlayerPosition => ({
  x: Math.min(
    Math.max(position.x, minimumX, PREVIEW_MINI_PLAYER_EDGE_GAP),
    Math.max(
      PREVIEW_MINI_PLAYER_EDGE_GAP,
      container.width - player.width - PREVIEW_MINI_PLAYER_EDGE_GAP,
    ),
  ),
  y: Math.min(
    Math.max(position.y, PREVIEW_MINI_PLAYER_EDGE_GAP),
    Math.max(
      PREVIEW_MINI_PLAYER_EDGE_GAP,
      container.height - player.height - PREVIEW_MINI_PLAYER_EDGE_GAP,
    ),
  ),
});

const overlapsObstacle = (
  position: PreviewMiniPlayerPosition,
  player: PreviewMiniPlayerSize,
  container: PreviewMiniPlayerSize,
  obstacles: PreviewMiniPlayerObstacles,
): boolean => {
  const span = spanOf(position.x, player.width);
  return (
    position.y + player.height > floorFor(span, container, obstacles) ||
    position.y < ceilingFor(span, obstacles)
  );
};

export function clampPreviewMiniPlayerPosition(
  position: PreviewMiniPlayerPosition,
  container: PreviewMiniPlayerSize,
  player: PreviewMiniPlayerSize,
  obstacles: PreviewMiniPlayerObstacles = NO_PREVIEW_MINI_PLAYER_OBSTACLES,
  minimumX = PREVIEW_MINI_PLAYER_EDGE_GAP,
): PreviewMiniPlayerPosition {
  const inside = clampToContainer(position, container, player, minimumX);
  if (!overlapsObstacle(inside, player, container, obstacles)) return inside;
  const gap = PREVIEW_MINI_PLAYER_EDGE_GAP;
  const fitRows = (x: number): PreviewMiniPlayerPosition => {
    const span = spanOf(x, player.width);
    return {
      x,
      y: Math.min(
        container.height - gap - player.height,
        Math.max(
          Math.min(inside.y, floorFor(span, container, obstacles) - gap - player.height),
          ceilingFor(span, obstacles) + gap,
          gap,
        ),
      ),
    };
  };
  const fallback = fitRows(inside.x);
  const { composer, detailsCard } = obstacles;
  const span = spanOf(inside.x, player.width);
  const beside = [composer, detailsCard]
    .filter(
      (obstacle): obstacle is NonNullable<typeof obstacle> =>
        obstacle !== null && spansOverlap(span, obstacle),
    )
    .flatMap((obstacle) => [obstacle.left - gap - player.width, obstacle.right + gap]);
  let best = fallback;
  let bestDistance = overlapsObstacle(fallback, player, container, obstacles)
    ? Number.POSITIVE_INFINITY
    : Math.abs(fallback.y - inside.y);
  for (const x of beside) {
    const candidate = fitRows(x);
    if (
      clampToContainer(candidate, container, player, minimumX).x !== x ||
      overlapsObstacle(candidate, player, container, obstacles)
    ) {
      continue;
    }
    const distance = Math.abs(x - inside.x) + Math.abs(candidate.y - inside.y);
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}

/** Clamp per layout without persisting so narrow containers preserve the chosen width. */
export function resolvePreviewMiniPlayerFrame(input: {
  readonly width: number | null;
  readonly position: PreviewMiniPlayerPosition | null;
  readonly source: PreviewMiniPlayerSourceSize;
  readonly container: PreviewMiniPlayerSize;
  readonly obstacles?: PreviewMiniPlayerObstacles;
}): PreviewMiniPlayerFrame {
  const {
    width,
    position,
    source,
    container,
    obstacles = NO_PREVIEW_MINI_PLAYER_OBSTACLES,
  } = input;
  const size = fitPreviewMiniPlayerWidth(
    width ?? defaultPreviewMiniPlayerWidth(source),
    source,
    availableArea(
      container,
      position && width ? { composer: obstacles.composer, detailsCard: null } : obstacles,
      position && width
        ? spanOf(clampToContainer(position, container, { width, height: 0 }).x, width)
        : null,
    ),
    width ?? undefined,
  );
  const { detailsCard } = obstacles;
  const anchor = (w: number) =>
    position ??
    (detailsCard
      ? { x: detailsCard.right - w, y: detailsCard.bottom + PREVIEW_MINI_PLAYER_EDGE_GAP }
      : {
          x: container.width - PREVIEW_MINI_PLAYER_EDGE_GAP - w,
          y: PREVIEW_MINI_PLAYER_EDGE_GAP,
        });
  const place = (player: PreviewMiniPlayerSize): PreviewMiniPlayerFrame => ({
    ...clampPreviewMiniPlayerPosition(anchor(player.width), container, player, obstacles),
    ...player,
  });
  const frame = place(size);
  if (width !== null || !overlapsObstacle(frame, size, container, obstacles)) return frame;
  // A stored width keeps its size on purpose.
  const area = availableArea(container, obstacles, spanOf(frame.x, size.width));
  return area.height < PREVIEW_MINI_PLAYER_MIN_SIZE.height
    ? frame
    : place(fitPreviewMiniPlayerWidth(size.width, source, area));
}

export function resizePreviewMiniPlayer(input: {
  readonly start: PreviewMiniPlayerFrame;
  readonly direction: PreviewMiniPlayerResizeDirection;
  readonly delta: PreviewMiniPlayerPosition;
  readonly source: PreviewMiniPlayerSourceSize;
  readonly container: PreviewMiniPlayerSize;
  readonly obstacles?: PreviewMiniPlayerObstacles;
}): PreviewMiniPlayerFrame {
  const {
    start,
    direction,
    delta,
    source,
    container,
    obstacles = NO_PREVIEW_MINI_PLAYER_OBSTACLES,
  } = input;
  const east = direction.includes("east");
  const west = direction.includes("west");
  const north = direction.includes("north");
  const south = direction.includes("south");
  const right = start.x + start.width;
  const bottom = start.y + start.height;
  const span = spanOf(start.x, start.width);
  const floor = floorFor(span, container, obstacles);
  const ceiling = ceilingFor(span, obstacles);
  const max = {
    width: west
      ? right - PREVIEW_MINI_PLAYER_EDGE_GAP
      : east
        ? container.width - PREVIEW_MINI_PLAYER_EDGE_GAP - start.x
        : container.width - PREVIEW_MINI_PLAYER_EDGE_GAP * 2,
    height: north
      ? bottom - ceiling - PREVIEW_MINI_PLAYER_EDGE_GAP
      : south
        ? floor - PREVIEW_MINI_PLAYER_EDGE_GAP - start.y
        : floor - ceiling - PREVIEW_MINI_PLAYER_EDGE_GAP * 2,
  };
  const desiredWidth = start.width + (east ? delta.x : west ? -delta.x : 0);
  // The second width is that of a frame too short to hold the whole picture above its bar.
  const startHeightWidth = Math.max(
    widthForPictureHeight(start.height - (source.barHeight ?? 0), source),
    Math.min(start.width, widthForPictureHeight(start.height, source)),
  );
  const desiredHeightWidth =
    startHeightWidth + widthForPictureHeight(south ? delta.y : north ? -delta.y : 0, source);
  const horizontal = east || west;
  const vertical = north || south;
  const aspectRatio = source.width / source.height;
  // Project onto the aspect-ratio diagonal; dominant-axis switching jumps when axes move in opposite
  // directions.
  const desired =
    horizontal && vertical
      ? (desiredWidth + desiredHeightWidth / aspectRatio ** 2) / (1 + 1 / aspectRatio ** 2)
      : horizontal
        ? desiredWidth
        : desiredHeightWidth;
  const size = fitPreviewMiniPlayerWidth(
    desired,
    source,
    max,
    Math.min(start.width, minimumPreviewMiniPlayerWidth(source)),
  );
  const position = clampPreviewMiniPlayerPosition(
    { x: west ? right - size.width : start.x, y: north ? bottom - size.height : start.y },
    container,
    size,
    obstacles,
  );
  return { ...position, ...size };
}
