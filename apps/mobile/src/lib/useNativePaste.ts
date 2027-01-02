import type { PasteEventPayload } from "expo-paste-input";
import { useCallback, useLayoutEffect, useRef } from "react";

/**
 * `beginPending` is called when Android starts staging pasted images off the UI thread and returns
 * what to call once their paste event (or failure) has been delivered, so a send can wait for it.
 */
export function useNativePaste(
  onImages: (uris: ReadonlyArray<string>) => void,
  beginPending?: (count: number) => () => void,
) {
  const pending = useRef<Array<() => void>>([]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- an unmounted native view cannot report that its staging ended
  useLayoutEffect(
    () => () => {
      for (const finish of pending.current.splice(0)) finish();
    },
    [],
  );
  return useCallback(
    (payload: PasteEventPayload) => {
      if (payload.type === "pending") {
        if (payload.delta > 0) {
          if (beginPending) pending.current.push(beginPending(payload.delta));
        } else pending.current.shift()?.();
      } else if (payload.type === "images" && payload.uris && payload.uris.length > 0) {
        onImages(payload.uris);
      }
    },
    [onImages, beginPending],
  );
}
