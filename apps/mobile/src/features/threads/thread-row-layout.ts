import { useAtomValue } from "@effect/atom-react";
import {
  MOBILE_DEFAULT_STORED_LAYOUT,
  hasStoredSidebarRowLayout,
  resolveSidebarRowLayout,
  withoutSidebarRowItem,
} from "@t3tools/client-runtime/thread-row-layout";
import { AsyncResult } from "effect/reactivity";

import { mobilePreferencesAtom } from "../../state/preferences";

const EMPTY_LAYOUT = {};

/**
 * The thread list card layouts saved on this device, resolved against mobile's defaults. Pinned
 * threads use the normal layout until they have one of their own.
 */
export function useThreadRowLayouts() {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const saved = AsyncResult.isSuccess(preferences) ? preferences.value : null;
  // The thread list does not track terminals, so the item never takes a line here.
  const resolve = (stored: Readonly<Record<string, ReadonlyArray<string>>>) =>
    withoutSidebarRowItem(
      resolveSidebarRowLayout(stored, MOBILE_DEFAULT_STORED_LAYOUT),
      "terminals",
    );
  const rowLayout = resolve(saved?.threadRowLayout ?? EMPTY_LAYOUT);
  const storedPinned = saved?.pinnedThreadRowLayout ?? EMPTY_LAYOUT;
  return {
    rowLayout,
    pinnedRowLayout: hasStoredSidebarRowLayout(storedPinned) ? resolve(storedPinned) : rowLayout,
  };
}
