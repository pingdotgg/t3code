import { useMemo, useSyncExternalStore } from "react";
import { Platform } from "nitro-ui-core";
import { type EdgeInsets, useRootContext } from "nitro-ui-renderer";

type Edge = keyof EdgeInsets;
type ViewController = ReturnType<typeof useRootContext>;

const ZERO: EdgeInsets = { top: 0, right: 0, bottom: 0, left: 0 };
const NOOP_STORE = {
  getSnapshot: () => ZERO,
  subscribe: () => () => {},
};

// Newly pushed iOS screens report all-zero insets before UIKit attaches them; on folded Duo
// devices the side rail gives a non-zero horizontal safe area, so seeding left/right avoids a
// full synchronous re-render mid-transition once the view controller attaches.
let cachedIosHorizontal: { readonly left: number; readonly right: number } = { left: 0, right: 0 };

function readInsets(viewController: ViewController): EdgeInsets {
  const raw = viewController.view.safeAreaInsets;
  if (Platform.OS === "ios") {
    const frameWidth = viewController.view.getFrame().width;
    if (frameWidth > 0) {
      if (raw.left !== cachedIosHorizontal.left || raw.right !== cachedIosHorizontal.right) {
        cachedIosHorizontal = { left: raw.left, right: raw.right };
      }
      return raw;
    }
    if (
      raw.top === 0 &&
      raw.bottom === 0 &&
      raw.left === 0 &&
      raw.right === 0 &&
      (cachedIosHorizontal.left > 0 || cachedIosHorizontal.right > 0)
    ) {
      return {
        top: 0,
        bottom: 0,
        left: cachedIosHorizontal.left,
        right: cachedIosHorizontal.right,
      };
    }
    return raw;
  }
  return raw;
}

function createSafeAreaStore(viewController: ViewController, edges: ReadonlyArray<Edge>) {
  if (edges.length === 0) return NOOP_STORE;
  const pick = (insets: EdgeInsets): EdgeInsets => {
    const next = { ...ZERO };
    for (const edge of edges) next[edge] = insets[edge];
    return next;
  };
  let snapshot = pick(readInsets(viewController));
  const getSnapshot = (): EdgeInsets => {
    const insets = readInsets(viewController);
    if (edges.some((edge) => insets[edge] !== snapshot[edge])) snapshot = pick(insets);
    return snapshot;
  };
  return {
    getSnapshot,
    subscribe: (onChange: () => void) => {
      let lastNotified = getSnapshot();
      const notify = () => {
        const next = getSnapshot();
        if (next === lastNotified) return;
        lastNotified = next;
        onChange();
      };
      // A detached iOS screen reads the cached side inset; attaching gives it a frame without
      // necessarily changing its raw insets, so re-read on size changes too.
      let subscriptions = [
        viewController.addOnSafeAreaInsetsChangedListener(notify),
        viewController.addOnSizeChangedListener(notify),
      ];
      return () => {
        for (const subscription of subscriptions) subscription.remove();
        // `notify` shares this scope, and a subscription holds `notify` natively even after
        // `remove`. Neither garbage collector sees that loop, so it would keep the whole screen.
        subscriptions = [];
      };
    },
  };
}

/**
 * The screen's top and side safe area, re-rendering only when one of `edges` changes. The screen
 * controller's top inset includes its navigation bar, which animates every frame while the bar
 * minimizes on scroll; a screen that reads all edges would re-render for each of those frames.
 * Unread edges are 0. The bottom comes from ./bottomInsets.ts, which knows the app's bottom chrome.
 */
export function useSafeArea(...edges: ReadonlyArray<Exclude<Edge, "bottom">>): EdgeInsets {
  return useSafeAreaEdges(edges);
}

/** Only for ./bottomInsets.ts. */
export function useSafeAreaEdges(edges: ReadonlyArray<Edge>): EdgeInsets {
  const viewController = useRootContext();
  const key = edges.join(",");
  const store = useMemo(
    () => createSafeAreaStore(viewController, key === "" ? [] : (key.split(",") as Edge[])),
    [viewController, key],
  );
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}
