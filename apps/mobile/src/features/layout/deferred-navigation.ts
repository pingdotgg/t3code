/** Hold in-place route changes while a workspace mutation or a native pop is still running. */
export function createDeferredNavigation() {
  let pending = 0;
  let latest: (() => void) | null = null;
  let endHold: (() => void) | null = null;
  const navigation = {
    run(action: () => void) {
      if (pending > 0) latest = action;
      else action();
    },
    waitFor(operation: Promise<unknown>) {
      pending += 1;
      const release = () => {
        pending -= 1;
        if (pending !== 0) return;
        const action = latest;
        latest = null;
        action?.();
      };
      void operation.then(release, release);
    },
    /**
     * Holds from `hold(true)` until `hold(false)`; repeating either call changes nothing. The held
     * action runs after the caller returns, so a route change the caller makes after `hold(false)`
     * still lands first.
     */
    hold(held: boolean) {
      if (held && !endHold) {
        const { promise, resolve } = Promise.withResolvers<void>();
        endHold = resolve;
        navigation.waitFor(promise);
      } else if (!held && endHold) {
        endHold();
        endHold = null;
      }
    },
  };
  return navigation;
}

/**
 * The app's one gate for selecting a thread or a Settings page: a new-task branch checkout holds
 * the selection until the draft route can be left, and native Back holds it until UIKit finishes
 * or cancels the card pop.
 */
export const threadSelectionDeferral = createDeferredNavigation();
