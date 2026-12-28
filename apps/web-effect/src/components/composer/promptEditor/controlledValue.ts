/** A draft text and the caret in it. */
export interface PromptSnapshot {
  readonly value: string;
  readonly cursor: number;
}

/**
 * Decides what the editor does with a draft the composer renders. The composer renders each edit
 * the editor reported, but later than it happened, so a report shown back is no change, even an
 * older one, and any other value is a rewrite the editor shows. The latest report shown back stays:
 * the composer can render it again (a send key does) before the edits that followed it.
 */
export function reconcileControlledValue(
  reported: ReadonlyArray<PromptSnapshot>,
  shown: PromptSnapshot,
  next: PromptSnapshot,
): { readonly reported: ReadonlyArray<PromptSnapshot>; readonly show: boolean } {
  const echoed = reported.findIndex(
    (entry) => entry.value === next.value && entry.cursor === next.cursor,
  );
  if (echoed >= 0) return { reported: reported.slice(echoed), show: false };
  if (next.value === shown.value && next.cursor === shown.cursor) return { reported, show: false };
  return { reported: [], show: true };
}
