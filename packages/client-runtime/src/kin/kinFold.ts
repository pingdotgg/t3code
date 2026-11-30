/**
 * A long list's first `cap` rows, the rest behind one "Show N more" that opens in place and closes
 * from "Show fewer". A list at or under the cap is whole, with no toggle.
 */
export function kinFold<R>(
  rows: ReadonlyArray<R>,
  cap: number,
  open: boolean,
  words: { readonly more: (count: number) => string; readonly fewer: string },
): { readonly rows: ReadonlyArray<R>; readonly toggle: string | null } {
  if (rows.length <= cap) return { rows, toggle: null };
  return open
    ? { rows, toggle: words.fewer }
    : { rows: rows.slice(0, cap), toggle: words.more(rows.length - cap) };
}
