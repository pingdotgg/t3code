/** Rows of one height under group headers, where a dragged row stays within its group. */
export type OrderRow<Group extends string, Item> =
  | { readonly kind: "header"; readonly group: Group; readonly offset: number }
  | {
      readonly kind: "row";
      readonly group: Group;
      readonly item: Item;
      /** Its place among the group's rows. */
      readonly index: number;
      readonly count: number;
      /** Where the group's first row starts. */
      readonly start: number;
      readonly offset: number;
    };

export type DraggableRow<Group extends string, Item> = Extract<
  OrderRow<Group, Item>,
  { readonly kind: "row" }
>;

export interface OrderRowHeights {
  readonly row: number;
  readonly header: number;
}

export function layOutOrderRows<Group extends string, Item>(
  groups: ReadonlyArray<{ readonly group: Group; readonly items: ReadonlyArray<Item> }>,
  heights: OrderRowHeights,
): { readonly rows: ReadonlyArray<OrderRow<Group, Item>>; readonly height: number } {
  const rows: OrderRow<Group, Item>[] = [];
  let offset = 0;
  for (const { group, items } of groups) {
    if (items.length === 0) continue;
    rows.push({ kind: "header", group, offset });
    const start = offset + heights.header;
    items.forEach((item, index) => {
      rows.push({
        kind: "row",
        group,
        item,
        index,
        count: items.length,
        start,
        offset: start + index * heights.row,
      });
    });
    offset = start + items.length * heights.row;
  }
  return { rows, height: offset };
}

/** The place in its group a row takes when dropped with its middle at `center` in the content. */
export const dropIndex = (
  row: DraggableRow<string, unknown>,
  center: number,
  rowHeight: number,
): number => Math.max(0, Math.min(row.count - 1, Math.floor((center - row.start) / rowHeight)));

/** How far a row moves to open the gap the dragged one would drop into. */
export function gapShift(
  row: OrderRow<string, unknown>,
  dragged: DraggableRow<string, unknown> | null,
  to: number,
  rowHeight: number,
): number {
  if (dragged === null || row.kind === "header" || row.group !== dragged.group) return 0;
  if (row.index > dragged.index && row.index <= to) return -rowHeight;
  if (row.index < dragged.index && row.index >= to) return rowHeight;
  return 0;
}
