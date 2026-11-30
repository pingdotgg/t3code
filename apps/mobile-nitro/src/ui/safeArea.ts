import { useMemo, useSyncExternalStore } from "react";
import { type EdgeInsets, useRootContext } from "react-nitro-renderer";

type Edge = keyof EdgeInsets;
type ViewController = ReturnType<typeof useRootContext>;

const ZERO: EdgeInsets = { top: 0, right: 0, bottom: 0, left: 0 };

function createSafeAreaStore(viewController: ViewController, edges: ReadonlyArray<Edge>) {
  const pick = (insets: EdgeInsets): EdgeInsets => {
    const next = { ...ZERO };
    for (const edge of edges) next[edge] = insets[edge];
    return next;
  };
  let snapshot = pick(viewController.view.safeAreaInsets);
  const getSnapshot = (): EdgeInsets => {
    const insets = viewController.view.safeAreaInsets;
    if (edges.some((edge) => insets[edge] !== snapshot[edge])) snapshot = pick(insets);
    return snapshot;
  };
  return {
    getSnapshot,
    subscribe: (onChange: () => void) => {
      let lastNotified = getSnapshot();
      return viewController.addOnSafeAreaInsetsChangedListener(() => {
        const next = getSnapshot();
        if (next === lastNotified) return;
        lastNotified = next;
        onChange();
      }).remove;
    },
  };
}

/**
 * The screen's safe area, re-rendering only when one of `edges` changes. The screen controller's
 * top inset includes its navigation bar, which animates every frame while the bar minimizes on
 * scroll; a screen that reads all edges would re-render for each of those frames. Unread edges
 * are 0.
 */
export function useSafeArea(...edges: ReadonlyArray<Edge>): EdgeInsets {
  const viewController = useRootContext();
  const key = edges.join(",");
  const store = useMemo(
    () => createSafeAreaStore(viewController, key === "" ? [] : (key.split(",") as Edge[])),
    [viewController, key],
  );
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}
