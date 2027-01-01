import { msg } from "gt-i18n";

/** A row's place among the rows of its group, which is as far as it can move. */
export interface RowPlace<Row extends { readonly group: string }> {
  readonly row: Row;
  readonly index: number;
  readonly count: number;
}

export function placeInGroups<Row extends { readonly group: string }>(
  rows: ReadonlyArray<Row>,
): ReadonlyArray<RowPlace<Row>> {
  const counts = new Map<string, number>();
  const indices = rows.map(({ group }) => {
    const index = counts.get(group) ?? 0;
    counts.set(group, index + 1);
    return index;
  });
  return rows.map((row, at) => ({ row, index: indices[at]!, count: counts.get(row.group)! }));
}

/** Where a row dragged by `distance` through the content lands in its group. */
export const dropIndex = (
  { index, count }: Pick<RowPlace<never>, "index" | "count">,
  distance: number,
  rowHeight: number,
): number => Math.max(0, Math.min(count - 1, index + Math.round(distance / rowHeight)));

/** A drop only counts in the order its drag started from: in another, it lands beside other rows. */
export const sameRowOrder = (left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean =>
  left.length === right.length && left.every((id, index) => id === right[index]);

/** How far a row moves to open the gap the dragged one would drop into. */
export function gapShift<Row extends { readonly group: string }>(
  { row, index }: RowPlace<Row>,
  dragged: RowPlace<Row> | null,
  to: number,
  rowHeight: number,
): number {
  if (dragged === null || row.group !== dragged.row.group) return 0;
  if (index > dragged.index && index <= to) return -rowHeight;
  if (index < dragged.index && index >= to) return rowHeight;
  return 0;
}

const EDGE = 56;

/** How fast a list scrolls, in points per millisecond, with the dragged row's middle at `y`. */
export const edgeScrollSpeed = (y: number, top: number, bottom: number): number =>
  y < top + EDGE
    ? -Math.min(1, (top + EDGE - y) / EDGE) / 2
    : y > bottom - EDGE
      ? Math.min(1, (y - bottom + EDGE) / EDGE) / 2
      : 0;

/** The moves a screen reader offers instead of dragging. */
export const rowMoves = ({ index, count }: Pick<RowPlace<never>, "index" | "count">) => [
  ...(index > 0
    ? [
        { id: "up", title: msg("Move up"), to: index - 1 },
        { id: "top", title: msg("Move to top"), to: 0 },
      ]
    : []),
  ...(index < count - 1
    ? [
        { id: "down", title: msg("Move down"), to: index + 1 },
        { id: "bottom", title: msg("Move to bottom"), to: count - 1 },
      ]
    : []),
];
