/** A draft text and the caret in it. */
export interface PromptSnapshot {
  readonly value: string;
  readonly cursor: number;
}

/**
 * Whether the editor shows a draft the composer renders. The editor numbers its edit reports in
 * order, and a render carries the number of the last one the composer took. A render behind the
 * editor's latest report is stale, a late echo whose later reports will each replace the draft;
 * otherwise the composer holds every edit, so a draft other than the shown one is its rewrite.
 */
export function showsControlledValue(
  latestReport: number,
  shown: PromptSnapshot,
  next: PromptSnapshot & { readonly editSeq: number },
): boolean {
  if (next.editSeq < latestReport) return false;
  return next.value !== shown.value || next.cursor !== shown.cursor;
}
