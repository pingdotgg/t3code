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

export interface ThreadFeedRowHeightsSnapshot {
  readonly layout: ThreadFeedRowLayout;
  /** Row id, height, item type; in feed order. */
  readonly rows: ReadonlyArray<readonly [string, number, string]>;
}

interface RememberedRow {
  readonly height: number;
  readonly type: string;
}

interface ThreadRowHeights {
  readonly layout: ThreadFeedRowLayout;
  readonly rows: Map<string, RememberedRow>;
  version: number;
}

const MAX_REMEMBERED_ROWS_PER_THREAD = 500;
export const MAX_PERSISTED_ROWS = 200;

const threads = new Map<string, ThreadRowHeights>();
let lastVersion = 0;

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
    entry = { layout, rows: new Map(), version: 0 };
    threads.set(threadKey, entry);
  }
  entry.rows.delete(row.id);
  entry.rows.set(row.id, { height, type: row.type });
  entry.version = ++lastVersion;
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

/** The heights of the last `MAX_PERSISTED_ROWS` rows of `rowIds` that have one. */
export function snapshotThreadFeedRowHeights(
  threadKey: string,
  rowIds: ReadonlyArray<string>,
): { readonly snapshot: ThreadFeedRowHeightsSnapshot; readonly version: number } | null {
  const entry = threads.get(threadKey);
  if (!entry) return null;
  const rows: Array<readonly [string, number, string]> = [];
  for (let index = rowIds.length - 1; index >= 0 && rows.length < MAX_PERSISTED_ROWS; index--) {
    const id = rowIds[index];
    const row = id === undefined ? undefined : entry.rows.get(id);
    if (id !== undefined && row) rows.push([id, row.height, row.type]);
  }
  if (rows.length === 0) return null;
  return { snapshot: { layout: entry.layout, rows: rows.reverse() }, version: entry.version };
}

/** Seeds heights saved by an earlier launch; heights measured this session win. */
export function seedThreadFeedRowHeights(
  threadKey: string,
  snapshot: ThreadFeedRowHeightsSnapshot,
) {
  if (threads.has(threadKey)) return;
  threads.set(threadKey, {
    layout: snapshot.layout,
    rows: new Map(snapshot.rows.map(([id, height, type]) => [id, { height, type }])),
    version: 0,
  });
}
