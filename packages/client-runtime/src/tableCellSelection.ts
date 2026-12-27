import { isSignedNumberDisplay, isSignedNumberText } from "./signedNumber.ts";

export interface SelectedTableCell {
  readonly input: string;
  /** Whether a spreadsheet would read the text as a formula unless it is escaped. */
  readonly isFormula: boolean;
}

export interface TableCellSource {
  readonly columns: number;
  /** The header row's values; without one, the top row only shows column letters. */
  readonly header: readonly string[] | undefined;
  /** The values of the row a `data-preview-row` names, or undefined while they load. */
  readonly rowAt: (index: number) => readonly string[] | undefined;
  /** Columns with signed numeric cells by row, from a file that types its cells. */
  readonly signedNumberColumns?: Partial<Record<number, readonly number[]>> | undefined;
}

/** A drag that overshoots into empty space also ends behind the table, but over hidden text at most. */
function selectsTextBehind(table: HTMLElement, range: Range): boolean {
  const behind = range.cloneRange();
  behind.setStartAfter(table);
  if (behind.collapsed) return false;
  const texts = table.ownerDocument.createTreeWalker(
    behind.commonAncestorContainer,
    NodeFilter.SHOW_TEXT,
    (node) =>
      behind.intersectsNode(node) &&
      node
        .textContent!.slice(0, node === behind.endContainer ? behind.endOffset : undefined)
        .trim() &&
      node.parentElement!.checkVisibility({ visibilityProperty: true })
        ? NodeFilter.FILTER_ACCEPT
        : NodeFilter.FILTER_REJECT,
  );
  return texts.nextNode() !== null;
}

/**
 * The cells a selection across a virtual table's `[role="row"]` elements covers, row by row, for
 * spreadsheet text; undefined when the browser should copy the selection itself.
 */
export function selectedTableCells(
  table: HTMLElement,
  range: Range,
  source: TableCellSource,
): SelectedTableCell[][] | undefined {
  if (selectsTextBehind(table, range)) return undefined;
  let rows: { from: number; cells: SelectedTableCell[] }[] = [];
  let lastIndex = -1;
  let selected = 0;
  for (const row of table.querySelectorAll<HTMLElement>('[role="row"]')) {
    if (!range.intersectsNode(row)) continue;
    // The cell an end was in left the page, so which cells were selected is no longer known.
    if (range.startContainer === row || range.endContainer === row) return undefined;
    const index = Number(row.dataset.previewRow ?? 0);
    const data = row.dataset.previewRow === undefined ? source.header : source.rowAt(index);
    if (!data) {
      if (row.dataset.previewRow === undefined) continue;
      // Its values are still loading, and a blank row would paste as if they were empty.
      return undefined;
    }
    // A boundary cell gives only its selected text, and none when the selection stops at its edge.
    const partial = new Map<number, string>();
    const mounted: number[] = [];
    const columns: number[] = [];
    for (const cell of row.querySelectorAll("[aria-colindex]")) {
      const column = Number(cell.getAttribute("aria-colindex")) - 1;
      mounted.push(column);
      if (!range.intersectsNode(cell)) continue;
      const startsHere = cell.contains(range.startContainer);
      const endsHere = cell.contains(range.endContainer);
      if (startsHere || endsHere) {
        const part = table.ownerDocument.createRange();
        part.selectNodeContents(cell);
        if (startsHere) part.setStart(range.startContainer, range.startOffset);
        if (endsHere) part.setEnd(range.endContainer, range.endOffset);
        const text = part.toString();
        if (!text && (endsHere || data[column])) continue;
        partial.set(column, text);
      }
      columns.push(column);
    }
    if (!columns.length) continue;
    // Columns scrolled out of the page are not mounted, but a row the selection crosses has them.
    const from = range.comparePoint(row, 0) === 0 ? 0 : columns[0]!;
    const to =
      range.comparePoint(row, row.childNodes.length) === 0 ? source.columns - 1 : columns.at(-1)!;
    // The outermost mounted column is out of view: the browser moved the selection's end there
    // when the cell it was in left the page.
    if ((from > 0 && from === mounted[0]) || (to < source.columns - 1 && to === mounted.at(-1)))
      return undefined;
    // Rows that scrolled away after the header must not vanish from between two copied ones.
    if (index !== lastIndex + 1) {
      rows = [];
      selected = 0;
    }
    lastIndex = index;
    selected += columns.length;
    rows.push({
      from,
      cells: Array.from({ length: to + 1 }, (_, i) => {
        const input = i < from ? "" : (partial.get(i) ?? data[i] ?? "");
        return {
          input,
          isFormula: source.signedNumberColumns
            ? (source.signedNumberColumns[index]?.includes(i) ?? false) &&
              isSignedNumberDisplay(input)
            : isSignedNumberText(input),
        };
      }),
    });
  }
  if (selected < 2) return undefined;
  const left = Math.min(...rows.map((row) => row.from));
  return rows.map((row) => row.cells.slice(left));
}
