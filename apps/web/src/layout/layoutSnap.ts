import type { LayoutDragRect } from "./layoutDrag";
import { LAYOUT_READABLE_COLUMN_PX } from "./layoutModel";

// Each entry is a column's relative width and number of stacked panes.
export type SnapPreset = readonly (readonly [weight: number, rows: number])[];

export interface SnapSlot {
  readonly preset: SnapPreset;
  readonly column: number;
  readonly row: number;
}

export interface SnapBox {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface SnapPickerTile extends SnapSlot {
  readonly fraction: SnapBox;
  readonly rect: SnapBox;
}

export interface SnapPickerState {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  readonly tiles: readonly (readonly SnapPickerTile[])[];
  readonly slot: SnapPickerTile | null;
}

export const SNAP_PRESETS: readonly SnapPreset[] = [
  [
    [1, 1],
    [1, 1],
  ],
  [
    [2, 1],
    [1, 1],
  ],
  [
    [1, 1],
    [1, 1],
    [1, 1],
  ],
  [
    [1, 1],
    [1, 2],
  ],
  [
    [1, 2],
    [1, 2],
  ],
  [
    [1, 1],
    [2, 1],
    [1, 1],
  ],
  [[1, 2]],
  [
    [1, 2],
    [1, 1],
  ],
];

const SNAP_MIN_PANE_HEIGHT_PX = 280;
/** Stays above pane tab rows so horizontal tab reordering is unaffected. */
const SNAP_TRIGGER_TOP_PX = 6;
/** Allows dragging slightly above the strip toward the top of the viewport. */
const SNAP_EXTEND_OUTSIDE_PX = 16;
const SNAP_PICKER_OFFSET_TOP_PX = 12;
const SNAP_PICKER_PADDING_PX = 12;
const SNAP_TILE_WIDTH_PX = 72;
const SNAP_TILE_HEIGHT_PX = 48;
const SNAP_TILE_GAP_PX = 12;
const SNAP_SLOT_GAP_PX = 2;
const SNAP_DISMISS_MARGIN_PX = 16;

export function snapUnits(preset: SnapPreset): number {
  return preset.reduce((sum, [weight]) => sum + weight, 0);
}

export function sameSnapSlot(a: SnapSlot | null, b: SnapSlot | null): boolean {
  if (a === null || b === null) return a === b;
  return a.preset === b.preset && a.column === b.column && a.row === b.row;
}

export function availableSnapPresets(strip: LayoutDragRect): readonly SnapPreset[] {
  const width = strip.right - strip.left;
  const height = strip.bottom - strip.top;
  return SNAP_PRESETS.filter(
    (preset) =>
      width >= snapUnits(preset) * LAYOUT_READABLE_COLUMN_PX &&
      preset.every(([, rows]) => height >= rows * SNAP_MIN_PANE_HEIGHT_PX),
  );
}

export function snapPicker(
  strip: LayoutDragRect,
  point: { x: number; y: number },
  wasOpen: boolean,
): SnapPickerState | null {
  const available = availableSnapPresets(strip);
  if (available.length === 0) return null;
  if (
    point.x < strip.left - SNAP_EXTEND_OUTSIDE_PX ||
    point.x > strip.right + SNAP_EXTEND_OUTSIDE_PX ||
    point.y < strip.top - SNAP_EXTEND_OUTSIDE_PX
  ) {
    return null;
  }

  const width =
    SNAP_PICKER_PADDING_PX * 2 +
    available.length * SNAP_TILE_WIDTH_PX +
    (available.length - 1) * SNAP_TILE_GAP_PX;
  const height = SNAP_PICKER_PADDING_PX * 2 + SNAP_TILE_HEIGHT_PX;
  const left = strip.left + (strip.right - strip.left - width) / 2;
  const top = strip.top + SNAP_PICKER_OFFSET_TOP_PX;

  const inTriggerBand = point.y <= strip.top + SNAP_TRIGGER_TOP_PX;
  const inPickerArea =
    point.x >= left - SNAP_DISMISS_MARGIN_PX &&
    point.x <= left + width + SNAP_DISMISS_MARGIN_PX &&
    point.y <= top + height + SNAP_DISMISS_MARGIN_PX;

  if (!inTriggerBand && !(wasOpen && inPickerArea)) return null;

  const halfGap = SNAP_SLOT_GAP_PX / 2;
  const tiles = available.map((preset, index) => {
    const units = snapUnits(preset);
    let offset = 0;
    const tileLeft = SNAP_PICKER_PADDING_PX + index * (SNAP_TILE_WIDTH_PX + SNAP_TILE_GAP_PX);
    const tileTop = SNAP_PICKER_PADDING_PX;
    return preset.flatMap(([weight, rows], column) => {
      const x = offset / units;
      offset += weight;
      const columnWidth = weight / units;
      return Array.from({ length: rows }, (_, row) => {
        const fraction = { left: x, top: row / rows, width: columnWidth, height: 1 / rows };
        const rawLeft = tileLeft + x * SNAP_TILE_WIDTH_PX;
        const rawTop = tileTop + (row / rows) * SNAP_TILE_HEIGHT_PX;
        const rawRight = rawLeft + columnWidth * SNAP_TILE_WIDTH_PX;
        const rawBottom = rawTop + (1 / rows) * SNAP_TILE_HEIGHT_PX;
        const insetLeft = column > 0 ? halfGap : 0;
        const insetRight = column < preset.length - 1 ? halfGap : 0;
        const insetTop = row > 0 ? halfGap : 0;
        const insetBottom = row < rows - 1 ? halfGap : 0;
        const rect = {
          left: rawLeft + insetLeft,
          top: rawTop + insetTop,
          width: Math.max(0, rawRight - rawLeft - insetLeft - insetRight),
          height: Math.max(0, rawBottom - rawTop - insetTop - insetBottom),
        };
        return { preset, column, row, fraction, rect };
      });
    });
  });

  const localX = point.x - left;
  const localY = point.y - top;
  // Hit-test un-gapped bounds so moving across the 2px gap between slots keeps hover active.
  let slot: SnapPickerTile | null = null;
  for (let index = 0; index < tiles.length && slot === null; index += 1) {
    const tileLeft = SNAP_PICKER_PADDING_PX + index * (SNAP_TILE_WIDTH_PX + SNAP_TILE_GAP_PX);
    const tileTop = SNAP_PICKER_PADDING_PX;
    slot =
      tiles[index]!.find((tile) => {
        const x0 = tileLeft + tile.fraction.left * SNAP_TILE_WIDTH_PX;
        const y0 = tileTop + tile.fraction.top * SNAP_TILE_HEIGHT_PX;
        return (
          localX >= x0 &&
          localX < x0 + tile.fraction.width * SNAP_TILE_WIDTH_PX &&
          localY >= y0 &&
          localY < y0 + tile.fraction.height * SNAP_TILE_HEIGHT_PX
        );
      }) ?? null;
  }

  return { left, top, width, height, tiles, slot };
}
