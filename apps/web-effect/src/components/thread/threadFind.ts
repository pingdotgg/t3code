import { isAttachmentOnlyBootstrapPrompt } from "@t3tools/shared/composerContextReferences";
import { proposedPlanTitle, stripDisplayedPlanMarkdown } from "@t3tools/shared/proposedPlanText";
import { countThreadSearchOccurrences } from "@t3tools/shared/threadSearch";

import type { ThreadRow } from "../../domain/thread/timeline.ts";

export interface ThreadFindMatch {
  readonly rowId: string;
  readonly occurrence: number;
}

export interface ThreadFindResult {
  readonly total: number;
  /** Rows with a match, in timeline order, each with how many matches it holds. */
  readonly hits: ReadonlyArray<{ readonly rowId: string; readonly count: number }>;
  readonly rowIds: ReadonlySet<string>;
}

const EMPTY: ThreadFindResult = { total: 0, hits: [], rowIds: new Set() };

// The projection keeps unchanged rows by identity, so a row's text is built once.
const searchTextCache = new WeakMap<ThreadRow, string>();

/** What find searches in a row: the messages and plans, as apps/web's ThreadFind indexes. */
function searchText(row: ThreadRow): string {
  const cached = searchTextCache.get(row);
  if (cached !== undefined) return cached;
  let text = "";
  switch (row._tag) {
    case "UserMessage":
      text = isAttachmentOnlyBootstrapPrompt(row.text) ? "" : row.text;
      break;
    case "AssistantMessage":
    case "SentMessage":
      text = row.text;
      break;
    case "ProposedPlan":
      text = `${proposedPlanTitle(row.markdown) ?? ""}\n${stripDisplayedPlanMarkdown(row.markdown)}`;
      break;
  }
  searchTextCache.set(row, text);
  return text;
}

let last: {
  readonly rows: ReadonlyArray<ThreadRow>;
  readonly query: string;
  readonly result: ThreadFindResult;
} | null = null;

/** Every match of `query` in the loaded rows. The view and update ask for the same pair. */
export function findInRows(rows: ReadonlyArray<ThreadRow>, query: string): ThreadFindResult {
  const needle = query.trim();
  if (needle.length === 0) return EMPTY;
  if (last !== null && last.rows === rows && last.query === needle) return last.result;
  const hits: Array<{ rowId: string; count: number }> = [];
  let total = 0;
  for (const row of rows) {
    const count = countThreadSearchOccurrences(searchText(row), needle);
    if (count === 0) continue;
    hits.push({ rowId: row.id, count });
    total += count;
  }
  const result = { total, hits, rowIds: new Set(hits.map((hit) => hit.rowId)) };
  last = { rows, query: needle, result };
  return result;
}

export function clampFindIndex(index: number, total: number): number {
  return total === 0 ? 0 : Math.min(Math.max(0, index), total - 1);
}

export function stepFindIndex(index: number, total: number, delta: number): number {
  return total === 0 ? 0 : (((clampFindIndex(index, total) + delta) % total) + total) % total;
}

/** The row and in-row occurrence of the `index`th match. */
export function findMatchAt(result: ThreadFindResult, index: number): ThreadFindMatch | null {
  let remaining = clampFindIndex(index, result.total);
  for (const hit of result.hits) {
    if (remaining < hit.count) return { rowId: hit.rowId, occurrence: remaining };
    remaining -= hit.count;
  }
  return null;
}
