/** The current source plus this many recent ones show as previews; the rest go in the searchable list. */
export const RECORDING_QUICK_PICKS = 5;

/**
 * Folds a fresh listing into the remembered order. Known ids keep their place and new ids follow
 * in listing order. A source that disappeared is dropped, except the current one: a closed window
 * must not quietly turn the recording into a recording of something else.
 */
export function mergeRecordingSourceOrder(
  order: ReadonlyArray<string>,
  available: ReadonlyArray<string>,
): string[] {
  const present = new Set(available);
  const kept = order.filter((id, index) => present.has(id) || index === 0);
  return [...new Set([...kept, ...available])];
}

/**
 * A preview tile trades places with the current source, so the previous choice stays one click
 * away in the slot that was clicked. A source picked from the list moves to the front.
 */
export function chooseRecordingSource(
  order: ReadonlyArray<string>,
  id: string,
  available: ReadonlyArray<string>,
): string[] {
  const index = order.indexOf(id);
  if (index <= 0) return [...order];
  const next = [...order];
  if (index <= RECORDING_QUICK_PICKS) {
    next[index] = next[0]!;
    next[0] = id;
  } else {
    next.splice(index, 1);
    next.unshift(id);
  }
  const present = new Set(available);
  return next.filter((candidate) => present.has(candidate));
}
