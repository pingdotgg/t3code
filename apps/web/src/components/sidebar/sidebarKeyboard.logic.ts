/**
 * Where an arrow, Home or End key moves focus among `count` items, wrapping at the ends; null for
 * any other key. An `index` of -1 (focus outside the items) moves to the first or last item.
 */
export function rovingTargetIndex(
  key: string,
  index: number,
  count: number,
  orientation: "vertical" | "horizontal" = "vertical",
): number | null {
  if (count === 0) return null;
  const [previous, next] =
    orientation === "vertical" ? ["ArrowUp", "ArrowDown"] : ["ArrowLeft", "ArrowRight"];
  switch (key) {
    case next:
      return (index + 1) % count;
    case previous:
      return index <= 0 ? count - 1 : index - 1;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}

/**
 * The next or previous key in list order that matches, starting beside `currentKey` and wrapping
 * around. Without a current key the search starts from the list's edge. Null when nothing else
 * matches.
 */
export function adjacentMatchingKey(input: {
  readonly keys: ReadonlyArray<string>;
  readonly currentKey: string | null;
  readonly direction: "previous" | "next";
  readonly matches: (key: string) => boolean;
}): string | null {
  const { keys, direction, matches } = input;
  const count = keys.length;
  const current = input.currentKey === null ? -1 : keys.indexOf(input.currentKey);
  const step = direction === "next" ? 1 : -1;
  const start = current !== -1 ? current : direction === "next" ? -1 : count;
  for (let offset = 1; offset <= count; offset += 1) {
    const key = keys[(((start + step * offset) % count) + count) % count]!;
    if (key !== input.currentKey && matches(key)) return key;
  }
  return null;
}

/** The saved view after the applied one, wrapping; the first view when none is applied. */
export function nextSavedViewId(
  views: ReadonlyArray<{ readonly id: string }>,
  activeViewId: string | null,
): string | null {
  if (views.length === 0) return null;
  const index = views.findIndex((view) => view.id === activeViewId);
  return views[(index + 1) % views.length]!.id;
}
