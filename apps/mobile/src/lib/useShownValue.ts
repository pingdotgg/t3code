import { useState } from "react";

/**
 * The last `value` for `key` while there is none: a dropped connection takes away a file's URL, and
 * with it the text read from there, but not what is already on screen.
 */
export function useShownValue<T>(key: string, value: T | null): T | null {
  const [shown, setShown] = useState<{ readonly key: string; readonly value: T } | null>(null);
  if (value !== null && (shown?.key !== key || shown.value !== value)) setShown({ key, value });
  return value ?? (shown?.key === key ? shown.value : null);
}
