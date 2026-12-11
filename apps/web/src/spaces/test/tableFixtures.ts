import type { SpaceBlock, SpaceRichText } from "@t2code/contracts/spaces";

import { id } from "./adapterHarness";

/** A root table block; a string cell is one plain run, the empty string an empty cell. */
export const tableBlock = (
  key: string,
  rows: readonly (readonly (string | SpaceRichText)[])[],
  extra: Partial<SpaceBlock> = {},
): SpaceBlock => ({
  id: id(key),
  parentId: null,
  order: key,
  type: "table",
  version: 1,
  content: {
    headerRow: true,
    rows: rows.map((row) =>
      row.map((cell) =>
        typeof cell === "string" ? (cell ? [{ text: cell, marks: [] }] : []) : cell,
      ),
    ),
  },
  ...extra,
});
