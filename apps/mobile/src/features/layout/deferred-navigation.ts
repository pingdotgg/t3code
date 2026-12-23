/** Hold in-place route changes while a workspace mutation or a native pop is still running. */
export function createDeferredNavigation() {
  let pending = 0;
  let latest: { readonly action: () => void; readonly popOnly: boolean } | null = null;
  let endHold: (() => void) | null = null;
  const navigation = {
    run(action: () => void) {
      if (pending > 0) latest = { action, popOnly: false };
      else action();
    },
    /** Like `run`, but waits only for `hold`, so a running checkout does not delay the action. */
    runAfterNativePop(action: () => void) {
      if (endHold) latest = { action, popOnly: true };
      else action();
    },
    waitFor(operation: Promise<unknown>) {
      pending += 1;
      const release = () => {
        pending -= 1;
        if (!latest || (latest.popOnly ? endHold : pending > 0)) return;
        const { action } = latest;
        latest = null;
        action();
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
 * The app's one thread-selection gate: a new-task branch checkout holds split-view thread
 * selection until the draft route can be left, and native Back holds it until UIKit finishes
 * or cancels the card pop. Opening a Settings page waits for native Back only.
 */
export const threadSelectionDeferral = createDeferredNavigation();
