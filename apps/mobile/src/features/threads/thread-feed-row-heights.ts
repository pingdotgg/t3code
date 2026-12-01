/**
 * Row heights the thread feed measured, kept for the session so reopening a thread estimates
 * each row at its last measured height. They are estimates only: Legend List still measures.
 */

export interface ThreadFeedRowLayout {
  /** Everything besides width that changes how a row wraps: text sizes, fonts, tool visibility. */
  readonly textKey: string;
  /** Content width the rows were laid out at; 0 while the pane has not measured. */
  readonly width: number;
  readonly windowWidth: number;
}

interface RememberedRow {
  readonly height: number;
  readonly type: string;
}

interface ThreadRowHeights {
  readonly layout: ThreadFeedRowLayout;
  readonly rows: Map<string, RememberedRow>;
}

const MAX_REMEMBERED_ROWS_PER_THREAD = 500;

const threads = new Map<string, ThreadRowHeights>();

// Before the pane measures, rows lay out at the width the same window gave them last time.
function layoutMatches(remembered: ThreadFeedRowLayout, current: ThreadFeedRowLayout) {
  if (remembered.textKey !== current.textKey) return false;
  return current.width > 0
    ? remembered.width === current.width
    : remembered.windowWidth === current.windowWidth;
}

/** Records a measured row height. A new layout drops the thread's heights from the old one. */
export function rememberThreadFeedRowHeight(
  threadKey: string,
  layout: ThreadFeedRowLayout,
  row: { readonly id: string; readonly type: string },
  height: number,
) {
  if (layout.width <= 0 || height <= 0) return;
  let entry = threads.get(threadKey);
  if (!entry || entry.layout.textKey !== layout.textKey || entry.layout.width !== layout.width) {
    entry = { layout, rows: new Map() };
    threads.set(threadKey, entry);
  }
  entry.rows.delete(row.id);
  entry.rows.set(row.id, { height, type: row.type });
  if (entry.rows.size > MAX_REMEMBERED_ROWS_PER_THREAD) {
    const oldest = entry.rows.keys().next().value;
    if (oldest !== undefined) entry.rows.delete(oldest);
  }
}

/** The remembered height for a row in the same layout and item type, else `fallback()`. */
export function estimateThreadFeedRowHeight(
  threadKey: string,
  layout: ThreadFeedRowLayout,
  row: { readonly id: string; readonly type: string },
  fallback: () => number | undefined,
): number | undefined {
  const entry = threads.get(threadKey);
  const remembered = entry && layoutMatches(entry.layout, layout) ? entry.rows.get(row.id) : null;
  return remembered && remembered.type === row.type ? remembered.height : fallback();
}
