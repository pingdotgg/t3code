import type { Table, TableCell } from "mdast";
import {
  SPACE_TABLE_MAX_COLUMNS,
  SPACE_TABLE_MAX_ROWS,
  type SpaceRichText,
} from "@t2code/contracts/spaces";

type Grid = SpaceRichText[][];

/**
 * A GFM table as consecutive-row `table` contents, each repeating the header row, or null when it
 * cannot be a table (too many columns, or a single row too large) and should stay a code block.
 * Ragged rows are padded to the header width.
 */
export function spaceTableChunks(
  table: Table,
  cellRuns: (cell: TableCell) => SpaceRichText,
  fits: (rows: Grid) => boolean,
): Grid[] | null {
  const [headerRow, ...bodyRows] = table.children;
  const width = headerRow?.children.length ?? 0;
  if (headerRow === undefined || width === 0 || width > SPACE_TABLE_MAX_COLUMNS) return null;
  const cells = (row: Table["children"][number]): SpaceRichText[] =>
    Array.from({ length: width }, (_, index) => {
      const cell = row.children[index];
      return cell === undefined ? [] : cellRuns(cell);
    });
  const header = cells(headerRow);
  if (!fits([header])) return null;
  const chunks: Grid[] = [[header]];
  for (const row of bodyRows) {
    const next = cells(row);
    const current = chunks.at(-1)!;
    const grown = [...current, next];
    if (grown.length <= SPACE_TABLE_MAX_ROWS && fits(grown)) {
      chunks[chunks.length - 1] = grown;
    } else if (fits([header, next])) {
      chunks.push([header, next]);
    } else {
      return null;
    }
  }
  return chunks;
}
