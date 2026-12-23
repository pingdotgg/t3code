/** Both mobile composer menus cap their list at this height, in points. */
export const COMPOSER_MENU_MAX_LIST_HEIGHT = 180;

const ROW_BATCH = 20;
const ROWS_BELOW = 15;
const MIN_ROW_HEIGHT = 36;
const TYPICAL_ROW_HEIGHT = 41;

/**
 * How many rows, from the first, a mobile composer menu mounts at a scroll offset. Rows above the
 * visible ones always stay mounted, so mounting more never moves what the reader sees.
 */
export function composerMenuRowsToMount(scrollOffset: number): number {
  const lastVisible = (Math.max(0, scrollOffset) + COMPOSER_MENU_MAX_LIST_HEIGHT) / MIN_ROW_HEIGHT;
  return Math.ceil((lastVisible + ROWS_BELOW) / ROW_BATCH) * ROW_BATCH;
}

/** Stands in for the rows not mounted yet, so the list keeps about its full scroll length. */
export function composerMenuUnmountedHeight(rowCount: number, mountedCount: number): number {
  return Math.max(0, rowCount - mountedCount) * TYPICAL_ROW_HEIGHT;
}
