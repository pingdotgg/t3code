import { useSyncExternalStore } from "react";

import { getDocumentActivity, subscribeDocumentActivity } from "../lib/documentActivity";
import { useOwnerWindow } from "../lib/ownerWindow";

/** Whether the window drawing the caller is visible. Losing focus alone does not count. */
export function useDocumentVisible(): boolean {
  const view = useOwnerWindow();
  return useSyncExternalStore(
    (onStoreChange) => subscribeDocumentActivity(onStoreChange, view),
    () => getDocumentActivity(view).visible,
    () => true,
  );
}
