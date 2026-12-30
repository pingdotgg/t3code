import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useState } from "react";

/**
 * Whether this view has shown the thread while it was listed, so archiving it closes the view,
 * while a view opened on an archived thread stays. A saved list can predate the archive, so
 * `listed` counts only a row of a live list.
 */
export function useClosesWhenArchived(ref: ScopedThreadRef | null, listed: boolean): boolean {
  const key = ref === null ? null : scopedThreadKey(ref);
  const [listedKey, setListedKey] = useState<string | null>(null);
  const nextListedKey = listed || listedKey === key ? key : null;
  if (nextListedKey !== listedKey) setListedKey(nextListedKey);
  return nextListedKey !== null;
}
