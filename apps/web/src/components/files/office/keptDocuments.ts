const KEPT_LIMIT = 2;
const KEPT_FOR_MS = 5 * 60_000;

/**
 * What a preview opened, kept for a few minutes after it unmounts (its right panel tab was left) so returning to it
 * reuses the work instead of preparing and laying out the file again. Each value dropped, for age or for room, is closed.
 */
export function keptDocuments<T>(close: (value: T) => void) {
  const kept: { value: T; timer: ReturnType<typeof setTimeout> }[] = [];
  const remove = (entry: (typeof kept)[number]) => {
    clearTimeout(entry.timer);
    kept.splice(kept.indexOf(entry), 1);
  };
  return {
    take(matches: (value: T) => boolean): T | undefined {
      const entry = kept.find((candidate) => matches(candidate.value));
      if (entry) remove(entry);
      return entry?.value;
    },
    keep(value: T) {
      const entry = {
        value,
        timer: setTimeout(() => {
          remove(entry);
          close(value);
        }, KEPT_FOR_MS),
      };
      kept.push(entry);
      const oldest = kept[0];
      if (kept.length > KEPT_LIMIT && oldest) {
        remove(oldest);
        close(oldest.value);
      }
    },
  };
}
