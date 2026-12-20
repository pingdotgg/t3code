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

// Newly pushed Android screens report all-zero insets until Fragment attach; per-scope caching
// lets repeated opens of the same screen kind (e.g. pushed thread vs tab-bar root) start at the
// real bottom inset and skip a mid-transition re-layout once WindowInsets arrive.
const cachedAndroidBottomByScope = new Map<string, number>();

// Newly pushed iOS screens also report all-zero insets before UIKit attaches them; on folded Duo
// devices the side rail gives a non-zero horizontal safe area, so seeding left/right avoids a
// full synchronous re-render mid-transition once the view controller attaches.
let cachedIosHorizontal: { readonly left: number; readonly right: number } = { left: 0, right: 0 };

function readInsets(viewController: ViewController, bottomCacheScope?: string): EdgeInsets {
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
  if (Platform.OS !== "android" || bottomCacheScope === undefined) return raw;
  if (raw.bottom > 0) {
    cachedAndroidBottomByScope.set(bottomCacheScope, raw.bottom);
    return raw;
  }
  // Only before the screen has a frame: once laid out, all-zero insets are real (e.g. a column).
  if (
    raw.top === 0 &&
    raw.left === 0 &&
    raw.right === 0 &&
    viewController.view.getFrame().width === 0
  ) {
    const cached = cachedAndroidBottomByScope.get(bottomCacheScope);
    if (cached !== undefined && cached > 0) {
      return { top: 0, right: 0, bottom: cached, left: 0 };
    }
  }
  return raw;
}

function createSafeAreaStore(
  viewController: ViewController,
  edges: ReadonlyArray<Edge>,
  bottomCacheScope?: string,
) {
  if (edges.length === 0) return NOOP_STORE;
  const pick = (insets: EdgeInsets): EdgeInsets => {
    const next = { ...ZERO };
    for (const edge of edges) next[edge] = insets[edge];
    return next;
  };
  let snapshot = pick(readInsets(viewController, bottomCacheScope));
  const getSnapshot = (): EdgeInsets => {
    const insets = readInsets(viewController, bottomCacheScope);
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
      const insets = viewController.addOnSafeAreaInsetsChangedListener(notify);
      // A detached iOS screen reads the cached side inset; attaching gives it a frame without
      // necessarily changing its raw insets, so re-read on size changes too.
      const size = viewController.addOnSizeChangedListener(notify);
      return () => {
        insets.remove();
        size.remove();
      };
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

const BOTTOM_EDGE: ReadonlyArray<Edge> = ["bottom"];

/** Bottom safe area seeded from the last attached screen in `scope` on Android. */
export function useCachedBottomSafeArea(scope: string): EdgeInsets {
  const viewController = useRootContext();
  const store = useMemo(
    () =>
      createSafeAreaStore(
        viewController,
        BOTTOM_EDGE,
        Platform.OS === "android" ? scope : undefined,
      ),
    [viewController, scope],
  );
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}
