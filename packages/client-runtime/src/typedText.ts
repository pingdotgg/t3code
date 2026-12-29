const SMART_QUOTES: ReadonlyMap<string, string> = new Map([
  ["\u2018", "'"],
  ["\u2019", "'"],
  ["\u201c", '"'],
  ["\u201d", '"'],
]);

/**
 * `next` with the phone keyboard's smart punctuation undone, so `--port` typed into an argument
 * doesn't become a dash. Only a single typed character is changed; pasted text stays as it is.
 */
export function plainTypedText(previous: string, next: string): string {
  let start = 0;
  while (start < previous.length && start < next.length && previous[start] === next[start]) start++;
  let end = 0;
  while (
    end < previous.length - start &&
    end < next.length - start &&
    previous[previous.length - 1 - end] === next[next.length - 1 - end]
  ) {
    end++;
  }
  const removed = previous.slice(start, previous.length - end);
  const inserted = next.slice(start, next.length - end);
  const plain =
    removed === "-" && /^[\u2013\u2014]$/.test(inserted)
      ? "--"
      : removed === ""
        ? SMART_QUOTES.get(inserted)
        : undefined;
  return plain === undefined ? next : next.slice(0, start) + plain + next.slice(next.length - end);
}

/** Whether an edit is the Return key: one newline typed at the cursor or over the selection. */
export function isReturnKeyEdit(previous: string, next: string): boolean {
  const index = next.indexOf("\n");
  if (index === -1) return false;
  const before = next.slice(0, index);
  const after = next.slice(index + 1);
  return (
    before.length + after.length <= previous.length &&
    previous.startsWith(before) &&
    previous.endsWith(after)
  );
}
