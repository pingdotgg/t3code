import { PAGE_VIEWPORT_WIDTH } from "./canvasPageBridge.ts";
import { type CanvasBounds, type CanvasNode, type CanvasSize } from "./canvasRows.ts";

/** screen = world × z + (x, y) */
export interface Camera {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

const MIN_ZOOM = 0.01;
const MAX_ZOOM = 8;
const FIT_PADDING = 48;
/** Room for the buttons above the canvas when it is fitted. */
const FIT_TOP_INSET = 36;
/** A page smaller than this on screen shows its name instead of running live. */
const LIVE_PAGE_MIN_SCREEN_WIDTH = 96;
function clampZoom(z: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));
}

export function fitCamera(
  bounds: CanvasBounds | null,
  viewport: CanvasSize,
  bottomInset: number,
): Camera {
  if (bounds === null || viewport.w === 0 || viewport.h === 0) return { x: 0, y: 0, z: 1 };
  const availableW = Math.max(1, viewport.w - FIT_PADDING * 2);
  const availableH = Math.max(1, viewport.h - FIT_PADDING * 2 - FIT_TOP_INSET - bottomInset);
  const z = clampZoom(Math.min(availableW / bounds.w, availableH / bounds.h, 1));
  return {
    x: FIT_PADDING + (availableW - bounds.w * z) / 2 - bounds.x * z,
    y: FIT_PADDING + FIT_TOP_INSET + (availableH - bounds.h * z) / 2 - bounds.y * z,
    z,
  };
}

export function zoomAround(
  camera: Camera,
  factor: number,
  screenX: number,
  screenY: number,
): Camera {
  const z = clampZoom(camera.z * factor);
  const worldX = (screenX - camera.x) / camera.z;
  const worldY = (screenY - camera.y) / camera.z;
  return { x: screenX - worldX * z, y: screenY - worldY * z, z };
}

/**
 * A page starts within this share of the view around it, and stops only once past the wider
 * margin or below the smaller width: each start is a new frame process, so a pan or zoom that
 * crosses the edge back and forth must not restart it.
 */
const LIVE_MARGIN = 0.5;
const KEEP_MARGIN = 1.5;
const KEEP_PAGE_MIN_SCREEN_WIDTH = 64;
/** Pages kept running out of view, the latest seen first, so a look back does not reload them. */
const KEPT_OUT_OF_VIEW = 6;
/**
 * Whether an item is large enough on screen to run (a page or render loads) rather than show its
 * name. A page loads at the zoom a full-width page would: its frame is the size it measured, so a
 * frame that came out too small still loads and measures again, rather than staying too small.
 */
function isBigEnough(node: CanvasNode, camera: Camera, wasLive: boolean): boolean {
  // Even a small thumbnail is meaningful when the user fits the entire board.
  if (node.kind === "visual" && (node.visual.kind === "image" || node.visual.kind === "video"))
    return true;
  const width =
    node.kind === "visual" && node.visual.kind === "page"
      ? Math.max(node.w, PAGE_VIEWPORT_WIDTH, node.viewport ? 0 : node.h)
      : node.w;
  return width * camera.z >= (wasLive ? KEEP_PAGE_MIN_SCREEN_WIDTH : LIVE_PAGE_MIN_SCREEN_WIDTH);
}

/**
 * The items that run, the latest seen last: those in or near the view, and a few seen before
 * it moved away from them. The caller keeps the last list while the view moves.
 */
export function liveItems(
  nodes: ReadonlyArray<CanvasNode>,
  camera: Camera,
  viewport: CanvasSize,
  previous: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const wasLive = new Set(previous);
  // Only a previously mounted item can be kept outside the viewport. Avoid
  // indexing all the other designs on every settled camera change.
  const distant = new Set<string>();
  const near: Array<string> = [];
  for (const node of nodes) {
    if (node.kind !== "visual") continue;
    const was = wasLive.has(node.id);
    if (!isBigEnough(node, camera, was)) continue;
    if (isNearScreen(node, camera, viewport, was ? KEEP_MARGIN : LIVE_MARGIN)) near.push(node.id);
    else if (was) distant.add(node.id);
  }
  const away = previous.filter((id) => distant.has(id)).slice(-KEPT_OUT_OF_VIEW);
  const next = [...away, ...near];
  return next.length === previous.length && next.every((id, index) => previous[index] === id)
    ? previous
    : next;
}

export function isOnScreen(node: CanvasNode, camera: Camera, viewport: CanvasSize): boolean {
  return isNearScreen(node, camera, viewport, 0);
}

function isNearScreen(
  node: CanvasNode,
  camera: Camera,
  viewport: CanvasSize,
  margin: number,
): boolean {
  const left = node.x * camera.z + camera.x;
  const top = node.y * camera.z + camera.y;
  const marginX = viewport.w * margin;
  const marginY = viewport.h * margin;
  return (
    left < viewport.w + marginX &&
    top < viewport.h + marginY &&
    left + node.w * camera.z > -marginX &&
    top + node.h * camera.z > -marginY
  );
}
