import {
  createNavigationContainerRef,
  type NavigationAction,
  type NavigationContainerRef,
  type NavigationState,
} from "@react-navigation/native";

import {
  activeAppWindowId,
  isAppWindowClosed,
  isAppWindowOpen,
  subscribeAppWindows,
  type AppWindowId,
} from "./appWindows";

type RootNavigation = NavigationContainerRef<ReactNavigation.RootParamList>;

/**
 * The navigation container of the window in use. Work that outlives a screen (a
 * draft route's branch checkout, notification taps, quick actions, Connect
 * onboarding) navigates through it instead of mounting hooks in the navigator.
 * Every window has a container of its own; this ref follows the active one.
 */
export const rootNavigationRef = createNavigationContainerRef<ReactNavigation.RootParamList>();

// In attach order: the newest stands in while its window is not registered yet.
const containers = new Map<AppWindowId, RootNavigation>();

function retarget() {
  const active = activeAppWindowId();
  if (active !== null) {
    rootNavigationRef.current = containers.get(active) ?? null;
  } else {
    // Only unregistered startup containers qualify for fallback; explicitly closed windows do not.
    let fallback: RootNavigation | null = null;
    for (const [windowId, container] of containers) {
      if (!isAppWindowClosed(windowId)) fallback = container;
    }
    rootNavigationRef.current = fallback;
  }
  // Work queued for a window that was still mounting runs in the ready one that took over.
  flushRootNavigationQueue();
}
subscribeAppWindows(retarget);

/**
 * Ref callback for a window's container. Android activity replacement mounts the
 * new root before the old one unmounts, so the old container must not clear the
 * ref the new one already owns.
 */
export function attachRootNavigation(
  windowId: AppWindowId,
  navigation: RootNavigation | null,
): () => void {
  if (navigation) {
    containers.delete(windowId);
    containers.set(windowId, navigation);
  }
  retarget();
  return () => {
    if (containers.get(windowId) === navigation) containers.delete(windowId);
    retarget();
  };
}

export function rootNavigationForWindow(windowId: AppWindowId): RootNavigation | null {
  return containers.get(windowId) ?? null;
}

/** The window app-wide navigation, such as an opened link, currently goes to. */
export function rootNavigationWindowId(): AppWindowId | null {
  for (const [windowId, container] of containers) {
    if (container === rootNavigationRef.current) return windowId;
  }
  return null;
}

/**
 * Where work that waits on one window's navigation state stands: it proceeds while that window
 * is the one in use, waits while another is, and is void once its window closed.
 */
export function rootNavigationWindowStatus(
  windowId: AppWindowId | null,
): "current" | "waiting" | "closed" {
  if (windowId === null) return "current";
  if (isAppWindowClosed(windowId)) return "closed";
  const container = containers.get(windowId);
  if (container === undefined) return isAppWindowOpen(windowId) ? "waiting" : "closed";
  return container === rootNavigationRef.current ? "current" : "waiting";
}

/** The root routes of every window, for state that lives as long as any window shows it. */
export function rootNavigationRoutes(): { readonly routes: NavigationState["routes"] } {
  return {
    routes: [...containers.entries()].flatMap(([windowId, container]) =>
      !isAppWindowClosed(windowId) && container.isReady()
        ? (container.getRootState()?.routes ?? [])
        : [],
    ),
  };
}

const pendingUntilReady: Array<() => void> = [];

/** Runs `navigate` now if the container is ready, otherwise once it becomes ready. */
export function whenRootNavigationReady(navigate: () => void): void {
  if (rootNavigationRef.isReady()) {
    navigate();
    return;
  }
  pendingUntilReady.push(navigate);
}

/** Wired to every container's `onReady`; the queue waits for the one in use. */
export function flushRootNavigationQueue(): void {
  if (!rootNavigationRef.isReady()) return;
  for (const navigate of pendingUntilReady.splice(0)) {
    try {
      navigate();
    } catch (error) {
      console.error("[navigation] queued navigation failed", error);
    }
  }
  flushPendingWarmUrls();
}

/**
 * `useLinkTo` for app services that live outside the navigator: the same
 * leading-'/' guard, then the href's action dispatched at the root once ready.
 */
export function linkToRootPath(href: string, toAction: (href: string) => NavigationAction): void {
  if (!href.startsWith("/")) throw new Error(`The href must start with '/' (${href}).`);
  whenRootNavigationReady(() => {
    rootNavigationRef.dispatch({
      target: rootNavigationRef.getRootState()?.key,
      ...toAction(href),
    });
  });
}

// One app-level warm-URL router: buffers URLs arriving while the selected window's container is
// still mounting, then delivers each URL once to whichever ready window owns navigation.
const warmUrlListeners = new Map<AppWindowId, (url: string) => void>();
const pendingWarmUrls: Array<string> = [];

function flushPendingWarmUrls(): void {
  if (!rootNavigationRef.isReady() || pendingWarmUrls.length === 0) return;
  const targetWindowId = rootNavigationWindowId();
  const listener = targetWindowId === null ? undefined : warmUrlListeners.get(targetWindowId);
  if (!listener) return;
  for (const url of pendingWarmUrls.splice(0)) {
    try {
      listener(url);
    } catch (error) {
      console.error("[navigation] queued URL delivery failed", error);
    }
  }
}

export function registerWindowUrlListener(
  windowId: AppWindowId,
  listener: (url: string) => void,
): () => void {
  warmUrlListeners.set(windowId, listener);
  flushPendingWarmUrls();
  return () => {
    if (warmUrlListeners.get(windowId) === listener) warmUrlListeners.delete(windowId);
  };
}

export function deliverWarmUrl(url: string): void {
  pendingWarmUrls.push(url);
  flushPendingWarmUrls();
}
