// Halo's Usage limits sheet: a full-height sheet that one downward swipe dismisses, opened through a
// helper that tells the chat behind it to hold its scroll position first.
import { sheetRoute } from "../layout/route-options";

export const HALO_USAGE_LIMITS_SHEET_ROUTE = sheetRoute({ detent: "full" });

const ROUTE_NAME = "ThreadUsageLimits";
const openingListeners = new Set<() => void>();

export function subscribeUsageLimitsSheetOpening(listener: () => void): () => void {
  openingListeners.add(listener);
  return () => {
    openingListeners.delete(listener);
  };
}

interface UsageLimitsNavigation {
  readonly getState?: () =>
    | {
        readonly index?: number;
        readonly routes?: ReadonlyArray<{ readonly name?: string }>;
      }
    | undefined;
  readonly navigate: (name: typeof ROUTE_NAME) => void;
}

/** Listeners run before navigating so the chat freezes before UIKit hides the keyboard. */
export function openUsageLimitsQuickSheet(navigation: UsageLimitsNavigation): void {
  const state = navigation.getState?.();
  const routes = state?.routes ?? [];
  const top = routes[state?.index ?? routes.length - 1];
  if (top?.name === ROUTE_NAME) return;
  for (const listener of openingListeners) listener();
  navigation.navigate(ROUTE_NAME);
}

/** No bounce on iOS so a downward drag on content that fits goes straight to the sheet dismiss. */
export function usageLimitsSheetScrollProps(platformOS: string) {
  return platformOS === "ios"
    ? { alwaysBounceVertical: false, nestedScrollEnabled: false }
    : { nestedScrollEnabled: platformOS === "android" };
}
