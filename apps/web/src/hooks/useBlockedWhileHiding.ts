import { useAtomValue } from "@effect/atom-react";
import { parseThreadKey } from "@t3tools/client-runtime/state/entities";
import { visibilityParentKey } from "@t3tools/client-runtime/state/threads";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { useAnyEnvironmentHiding, useQuietThreadShell } from "../state/entities";
import { environmentThreadShells } from "../state/threads";

/**
 * Whether tag hiding keeps a thread the lists leave out closed. Cached detail can predate a tag or
 * an archive, so while hiding such a thread opens only as the child of a loaded, visible parent
 * (lineage never changes); anything else stays closed. A null ref is a listed thread.
 */
export function useBlockedWhileHiding(
  unlistedRef: ScopedThreadRef | null,
  unlistedThread: Parameters<typeof visibilityParentKey>[1] | null,
): boolean {
  const hidingAnywhere = useAnyEnvironmentHiding();
  const hiddenKeys = useAtomValue(environmentThreadShells.hiddenThreadKeysAtom);
  const parentKey =
    unlistedRef === null || unlistedThread === null
      ? null
      : visibilityParentKey(unlistedRef.environmentId, unlistedThread);
  const parentShell = useQuietThreadShell(parentKey === null ? null : parseThreadKey(parentKey));
  return (
    hidingAnywhere &&
    unlistedRef !== null &&
    !(parentKey !== null && parentShell !== null && !hiddenKeys.has(parentKey))
  );
}
