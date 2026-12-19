import {
  resolveComposerDispatchMode,
  type ActiveTurnComposerAction,
} from "@t3tools/client-runtime/state/composer-dispatch";
import type { VoiceTranscriptSegment } from "@t3tools/client-runtime/voice-input";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts";

import type { DraftComposerAttachment } from "../../../lib/composerImages";
import type { FollowUpBehavior } from "../../../lib/followUpBehavior";
import {
  DEFAULT_MARKUP_FADE_HOLD,
  DEFAULT_MARKUP_INK_COLOR,
  MARKUP_FADE_HOLD_MS as FADE_HOLDS,
  MARKUP_INK_COLOR_HEX,
} from "../../../lib/markupPreferences";
import { basename } from "../filePath";
import type { InkMark, ScrawlTool } from "./scrawlInk";

export const MARKUP_INK_COLOR = MARKUP_INK_COLOR_HEX[DEFAULT_MARKUP_INK_COLOR];
export const MARKUP_FADE_HOLD_MS = FADE_HOLDS[DEFAULT_MARKUP_FADE_HOLD];
export const MARKUP_FADE_DURATION_MS = 950;
export const MARKUP_TILE_WINDOW_MS = 2_500;
export const MARKUP_MAX_TILES = 9;
export const MARKUP_NEAR_TILE_TOLERANCE_MS = 2_500;
export const MARKUP_MOSAIC_FILENAME = "markup-mosaic.jpg";

export type MarkupInkTool = Exclude<ScrawlTool, "scroll">;

export interface NormalizedPoint {
  readonly x: number;
  readonly y: number;
}

export interface NormalizedScreenBounds {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

export type ScreenRegion =
  | "top-left"
  | "top-center"
  | "top-right"
  | "middle-left"
  | "center"
  | "middle-right"
  | "bottom-left"
  | "bottom-center"
  | "bottom-right";

export interface DictationMarkupScreen {
  readonly id: string;
  readonly uri: string;
  readonly width: number;
  readonly height: number;
  readonly capturedAtMs: number;
}

export interface DictationMarkupStroke {
  readonly id: number;
  readonly screenId: string;
  /** Dictation elapsed ms when the finger touched down. */
  readonly t0Ms: number;
  /** Dictation elapsed ms when the finger lifted. */
  readonly t1Ms: number;
  readonly tool: MarkupInkTool;
  readonly path: string;
  readonly fillPath?: string | undefined;
  readonly color?: string | undefined;
  readonly strokeWidth?: number | undefined;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly normalizedBounds: NormalizedScreenBounds;
  /** Normalized [0..1] badge anchor near the start of the stroke. */
  readonly anchor: NormalizedPoint;
  readonly region: ScreenRegion;
}

export interface DictationMarkupTile {
  readonly index: number;
  readonly screen: DictationMarkupScreen;
  readonly startMs: number;
  readonly endMs: number;
  readonly strokes: ReadonlyArray<DictationMarkupStroke>;
  readonly normalizedBounds: NormalizedScreenBounds;
  readonly region: ScreenRegion;
}

export interface MosaicGridLayout {
  readonly columns: number;
  readonly rows: number;
  readonly tileWidth: number;
  readonly tileHeight: number;
  readonly gap: number;
  readonly padding: number;
  readonly width: number;
  readonly height: number;
}

export interface PlacedMarkBadge {
  readonly strokeId: number;
  readonly number: number;
  readonly x: number;
  readonly y: number;
  readonly radius: number;
}

export type ThreadComposerDispatchDecision =
  | { readonly kind: "dispatch"; readonly dispatchMode: ActiveTurnComposerAction | null }
  | { readonly kind: "block-steer-unavailable" };

const CIRCLED_NUMBERS = [
  "①",
  "②",
  "③",
  "④",
  "⑤",
  "⑥",
  "⑦",
  "⑧",
  "⑨",
  "⑩",
  "⑪",
  "⑫",
  "⑬",
  "⑭",
  "⑮",
  "⑯",
  "⑰",
  "⑱",
  "⑲",
  "⑳",
] as const;

export function circledNumber(index: number): string {
  return CIRCLED_NUMBERS[index - 1] ?? `(${index})`;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function clamp01(value: number): number {
  return clamp(value, 0, 1);
}

export function normalizeScreenPoint(
  point: { readonly x: number; readonly y: number },
  viewport: { readonly width: number; readonly height: number },
): NormalizedPoint {
  const width = viewport.width > 0 ? viewport.width : 1;
  const height = viewport.height > 0 ? viewport.height : 1;
  return {
    x: clamp01(point.x / width),
    y: clamp01(point.y / height),
  };
}

export function normalizeScreenBounds(
  bounds: InkMark["bounds"],
  viewport: { readonly width: number; readonly height: number },
): NormalizedScreenBounds {
  const width = viewport.width > 0 ? viewport.width : 1;
  const height = viewport.height > 0 ? viewport.height : 1;
  const left = clamp01(bounds.left / width);
  const right = clamp01(bounds.right / width);
  const top = clamp01(bounds.top / height);
  const bottom = clamp01(bounds.bottom / height);
  return {
    left: Math.min(left, right),
    top: Math.min(top, bottom),
    right: Math.max(left, right),
    bottom: Math.max(top, bottom),
  };
}

export function screenRegionForBounds(bounds: NormalizedScreenBounds): ScreenRegion {
  const cx = (bounds.left + bounds.right) / 2;
  const cy = (bounds.top + bounds.bottom) / 2;
  const vertical = cy < 1 / 3 ? "top" : cy > 2 / 3 ? "bottom" : "middle";
  const horizontal = cx < 1 / 3 ? "left" : cx > 2 / 3 ? "right" : "center";
  if (vertical === "middle") {
    return horizontal === "center" ? "center" : `middle-${horizontal}`;
  }
  return `${vertical}-${horizontal}`;
}

export function mergeNormalizedBounds(
  items: ReadonlyArray<NormalizedScreenBounds>,
): NormalizedScreenBounds {
  const first = items[0];
  if (!first) return { left: 0, top: 0, right: 0, bottom: 0 };
  let left = first.left;
  let top = first.top;
  let right = first.right;
  let bottom = first.bottom;
  for (let i = 1; i < items.length; i += 1) {
    const item = items[i]!;
    left = Math.min(left, item.left);
    top = Math.min(top, item.top);
    right = Math.max(right, item.right);
    bottom = Math.max(bottom, item.bottom);
  }
  return { left, top, right, bottom };
}

export function formatMarkupTimecode(ms: number): string {
  const tenthsTotal = Math.max(0, Math.round(ms / 100));
  const tenths = tenthsTotal % 10;
  const totalSeconds = Math.floor(tenthsTotal / 10);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${tenths}`;
}

export function formatNormalizedBounds(bounds: NormalizedScreenBounds): string {
  const fmt = (value: number) => clamp01(value).toFixed(2);
  return `[${fmt(bounds.left)}, ${fmt(bounds.top)}, ${fmt(bounds.right)}, ${fmt(bounds.bottom)}]`;
}

export function groupMarkupStrokesIntoTiles(
  strokes: ReadonlyArray<DictationMarkupStroke>,
  screens: ReadonlyArray<DictationMarkupScreen>,
  options?: {
    readonly windowMs?: number;
    readonly maxTiles?: number;
  },
): ReadonlyArray<DictationMarkupTile> {
  const windowMs = options?.windowMs ?? MARKUP_TILE_WINDOW_MS;
  const maxTiles = options?.maxTiles ?? MARKUP_MAX_TILES;
  if (strokes.length === 0 || screens.length === 0 || maxTiles <= 0) return [];

  const screenById = new Map(screens.map((screen) => [screen.id, screen]));
  const ordered = [...strokes].sort((a, b) => a.t0Ms - b.t0Ms || a.id - b.id);

  type MutableTile = {
    readonly screen: DictationMarkupScreen;
    startMs: number;
    endMs: number;
    strokes: DictationMarkupStroke[];
  };
  const groups: MutableTile[] = [];

  for (const stroke of ordered) {
    const screen = screenById.get(stroke.screenId);
    if (!screen) continue;
    const strokeStart = Math.max(0, stroke.t0Ms);
    const strokeEnd = Math.max(strokeStart, stroke.t1Ms);
    const current = groups.at(-1);
    if (current && current.screen.id === screen.id && strokeStart - current.endMs <= windowMs) {
      current.strokes.push(stroke);
      current.endMs = Math.max(current.endMs, strokeEnd);
      continue;
    }
    if (groups.length >= maxTiles) break;
    groups.push({
      screen,
      startMs: strokeStart,
      endMs: strokeEnd,
      strokes: [stroke],
    });
  }

  return groups.map((group, idx) => {
    const normalizedBounds = mergeNormalizedBounds(
      group.strokes.map((stroke) => stroke.normalizedBounds),
    );
    return {
      index: idx + 1,
      screen: group.screen,
      startMs: group.startMs,
      endMs: group.endMs,
      strokes: group.strokes,
      normalizedBounds,
      region: screenRegionForBounds(normalizedBounds),
    };
  });
}

/**
 * Places numbered circular badges near each mark's anchor inside a tile, iteratively nudging
 * overlapping badges apart so every badge stays readable and clear of the tile header pill.
 */
export function layoutMarkBadges(input: {
  readonly strokes: ReadonlyArray<DictationMarkupStroke>;
  readonly tileWidth: number;
  readonly tileHeight: number;
  readonly badgeRadius?: number;
  readonly headerClearance?: { readonly width: number; readonly height: number };
}): ReadonlyArray<PlacedMarkBadge> {
  if (input.strokes.length <= 1) return [];
  const radius = input.badgeRadius ?? 10;
  const margin = radius + 4;
  const maxX = Math.max(margin, input.tileWidth - margin);
  const maxY = Math.max(margin, input.tileHeight - margin);
  const headerW = input.headerClearance?.width ?? 96;
  const headerH = input.headerClearance?.height ?? 32;
  const minDist = radius * 2 + 4;

  const placed = input.strokes.map((stroke, idx) => {
    let x = clamp(stroke.anchor.x * input.tileWidth - radius * 0.6, margin, maxX);
    let y = clamp(stroke.anchor.y * input.tileHeight - radius * 0.6, margin, maxY);
    if (x < headerW + radius && y < headerH + radius) {
      y = clamp(headerH + radius + 4, margin, maxY);
    }
    return { strokeId: stroke.id, number: idx + 1, x, y, radius };
  });

  for (let pass = 0; pass < 14; pass += 1) {
    let moved = false;
    for (let i = 0; i < placed.length; i += 1) {
      for (let j = i + 1; j < placed.length; j += 1) {
        const a = placed[i]!;
        const b = placed[j]!;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.hypot(dx, dy);
        if (dist >= minDist) continue;
        moved = true;
        const overlap = (minDist - dist) / 2 + 0.5;
        const ux = dist > 0.001 ? dx / dist : 0.894;
        const uy = dist > 0.001 ? dy / dist : 0.447;
        a.x = clamp(a.x - ux * overlap, margin, maxX);
        a.y = clamp(a.y - uy * overlap, margin, maxY);
        b.x = clamp(b.x + ux * overlap, margin, maxX);
        b.y = clamp(b.y + uy * overlap, margin, maxY);
      }
    }
    for (const item of placed) {
      if (item.x < headerW + radius && item.y < headerH + radius) {
        item.y = clamp(headerH + radius + 4, margin, maxY);
      }
    }
    if (!moved) break;
  }

  return placed;
}

export function resolveMosaicLayout(tileCount: number, aspectRatio = 9 / 19.5): MosaicGridLayout {
  const clampedCount = Math.max(1, Math.min(MARKUP_MAX_TILES, Math.floor(tileCount)));
  const columns = clampedCount === 1 ? 1 : clampedCount <= 4 ? 2 : 3;
  const rows = Math.ceil(clampedCount / columns);
  const safeAspect =
    Number.isFinite(aspectRatio) && aspectRatio > 0.25 && aspectRatio < 4 ? aspectRatio : 9 / 19.5;
  const tileWidth = columns === 1 ? 360 : columns === 2 ? 300 : 240;
  const tileHeight = Math.max(120, Math.round(tileWidth / safeAspect));
  const gap = 8;
  const padding = 8;
  const width = padding * 2 + columns * tileWidth + (columns - 1) * gap;
  const height = padding * 2 + rows * tileHeight + (rows - 1) * gap;
  return { columns, rows, tileWidth, tileHeight, gap, padding, width, height };
}

function describeStroke(stroke: DictationMarkupStroke, badgeNumber?: number): string {
  const t0 = formatMarkupTimecode(stroke.t0Ms);
  const t1 = formatMarkupTimecode(stroke.t1Ms);
  const time = t0 === t1 ? t0 : `${t0}–${t1}`;
  const prefix = badgeNumber !== undefined ? `${circledNumber(badgeNumber)} ` : "";
  return `${prefix}(${time}) ${stroke.region} ${formatNormalizedBounds(stroke.normalizedBounds)} · ${stroke.tool}`;
}

function describeTile(tile: DictationMarkupTile): string {
  const start = formatMarkupTimecode(tile.startMs);
  const end = formatMarkupTimecode(tile.endMs);
  const timeRange = start === end ? start : `${start}–${end}`;
  if (tile.strokes.length === 1) {
    const only = tile.strokes[0]!;
    return `- #${tile.index} (${timeRange}) ${tile.region} ${formatNormalizedBounds(tile.normalizedBounds)} · ${only.tool}`;
  }
  const marks = tile.strokes.map((stroke, idx) => describeStroke(stroke, idx + 1)).join("; ");
  return `- #${tile.index} (${timeRange}) ${tile.region} ${formatNormalizedBounds(tile.normalizedBounds)}: ${marks}`;
}

function describeNarrationSegment(
  segment: VoiceTranscriptSegment,
  tiles: ReadonlyArray<DictationMarkupTile>,
): string {
  const startMs = Math.max(0, segment.startMs);
  const endMs = Math.max(startMs, segment.endMs);
  const gaps = tiles.map((tile) => Math.max(0, startMs - tile.endMs, tile.startMs - endMs));
  const overlapping = gaps.flatMap((gap, index) => (gap === 0 ? [tiles[index]!.index] : []));
  const closest = gaps.length > 0 ? Math.min(...gaps) : Number.POSITIVE_INFINITY;
  const reference =
    overlapping.length > 0
      ? ` · ${overlapping.map((id) => `#${id}`).join(", ")}`
      : closest <= MARKUP_NEAR_TILE_TOLERANCE_MS
        ? ` · near #${tiles[gaps.indexOf(closest)]!.index}`
        : "";
  return `[${formatMarkupTimecode(startMs)}–${formatMarkupTimecode(endMs)}${reference}] ${segment.text.trim()}`;
}

export function formatDictationMarkupText(input: {
  readonly htmlName?: string;
  readonly tiles: ReadonlyArray<DictationMarkupTile>;
  readonly transcript: string;
  readonly segments: ReadonlyArray<VoiceTranscriptSegment>;
  readonly durationMs: number;
}): string {
  const { htmlName, tiles, durationMs } = input;
  const transcript = input.transcript.trim();
  const title =
    htmlName === undefined
      ? "Screen Markup"
      : `HTML Markup · ${JSON.stringify(basename(htmlName.split(/[?#]/, 1)[0] ?? ""))}`;
  if (tiles.length === 0) {
    if (!transcript || htmlName === undefined) return transcript;
    return `${title}\n\n${transcript}`.slice(0, PROVIDER_SEND_TURN_MAX_INPUT_CHARS);
  }

  const segments = [...input.segments]
    .sort((a, b) => a.startMs - b.startMs)
    .filter((segment) => segment.text.trim().length > 0);
  const effectiveDurationMs = Math.max(
    durationMs,
    tiles.at(-1)?.endMs ?? 0,
    segments.at(-1)?.endMs ?? 0,
  );
  const tileWord = tiles.length === 1 ? "tile" : "tiles";

  const lines: string[] = [
    `${title} (${MARKUP_MOSAIC_FILENAME} · ${tiles.length} ${tileWord} · ${formatMarkupTimecode(effectiveDurationMs)})`,
    ...tiles.map(describeTile),
  ];

  if (segments.length > 0) {
    lines.push(
      "",
      "Narration:",
      ...segments.map((segment) => describeNarrationSegment(segment, tiles)),
    );
  } else if (transcript.length > 0) {
    lines.push("", "Narration (timing unavailable):", transcript);
  }

  const text = lines.join("\n");
  return text.length <= PROVIDER_SEND_TURN_MAX_INPUT_CHARS
    ? text
    : text.slice(0, PROVIDER_SEND_TURN_MAX_INPUT_CHARS);
}

export function isMarkupAttachment(
  attachment: Pick<DraftComposerAttachment, "type" | "name">,
): boolean {
  return attachment.type === "image" && attachment.name === MARKUP_MOSAIC_FILENAME;
}

export function draftHasMarkupAttachment(
  attachments: ReadonlyArray<Pick<DraftComposerAttachment, "type" | "name">>,
): boolean {
  return attachments.some(isMarkupAttachment);
}

export function resolveThreadComposerDispatch(input: {
  readonly activeThreadBusy: boolean;
  readonly canSteerActiveTurn: boolean;
  readonly setupRunning: boolean;
  readonly followUpBehavior: FollowUpBehavior;
  readonly followUpOverride?: ActiveTurnComposerAction | undefined;
  readonly redirectsApproval: boolean;
  readonly isMarkupDraft: boolean;
}): ThreadComposerDispatchDecision {
  if (input.isMarkupDraft && (input.activeThreadBusy || input.setupRunning)) {
    if (input.followUpOverride === "queue") {
      return { kind: "dispatch", dispatchMode: "queue" };
    }
    if (!input.canSteerActiveTurn || input.setupRunning) {
      return { kind: "block-steer-unavailable" };
    }
    if (input.followUpOverride === "restart") {
      return { kind: "dispatch", dispatchMode: "restart" };
    }
    return { kind: "dispatch", dispatchMode: "steer" };
  }

  const activeTurnDefault = input.redirectsApproval ? "steer" : input.followUpBehavior;
  const followUpAction = resolveComposerDispatchMode({
    running: input.activeThreadBusy && input.canSteerActiveTurn,
    alternateModifier:
      input.followUpOverride !== undefined && input.followUpOverride !== activeTurnDefault,
    activeTurnDefault,
  });
  const dispatchMode = input.setupRunning
    ? "queue"
    : followUpAction === "auto"
      ? null
      : followUpAction;
  return { kind: "dispatch", dispatchMode };
}
