// oxlint-disable effecttsgo/global-timers -- The sample timer is owned by the Electron window input lifecycle.

import { loadMacKeyboard } from "./MacKeyHold.ts";

const SAMPLE_INTERVAL_MS = 100;

export function makeMacCommandReleaseWatcher(
  onReset: () => void,
  onReadFailure: (cause: unknown) => void,
) {
  let pending: NodeJS.Timeout | undefined;
  let unavailable = false;

  const stop = () => {
    clearTimeout(pending);
    pending = undefined;
  };
  const reset = () => {
    if (pending === undefined) return;
    stop();
    onReset();
  };
  // The switcher can consume Command up without deactivating the selected app.
  const sample = () => {
    const scheduled = setTimeout(async () => {
      let held: boolean;
      try {
        const keyboard = await loadMacKeyboard();
        if (pending !== scheduled) return;
        held = keyboard.isCommandDown();
      } catch (cause) {
        if (pending !== scheduled) return;
        stop();
        unavailable = true;
        onReadFailure(cause);
        return;
      }
      if (held) sample();
      else reset();
    }, SAMPLE_INTERVAL_MS);
    pending = scheduled.unref();
  };

  return {
    start: () => {
      if (pending === undefined && !unavailable) sample();
    },
    stop,
    reset,
  };
}
