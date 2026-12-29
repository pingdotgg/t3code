import { useSyncExternalStore } from "react";
import type { SharedValue } from "react-native-reanimated";

type ComposerClearance = {
  /** From the window's bottom edge to the composer's top edge while the keyboard is closed. */
  readonly height: number;
  /** The part of `height` the composer gives up while it rides the keyboard. */
  readonly keyboardOverlap: number;
  /** The row of controls floating above the composer, while it shows. */
  readonly controlRow: number;
  /** How far a menu or card opened from the composer pushes that row up. */
  readonly lift: SharedValue<number> | null;
};

const NO_COMPOSER: ComposerClearance = {
  height: 0,
  keyboardOverlap: 0,
  controlRow: 0,
  lift: null,
};

let shown: { latest: ComposerClearance } | null = null;
// Only a mounted dictation pill listens, so reports cost an assignment while nothing is recording.
const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** One screen's bottom composer, which the floating dictation pill must not cover. */
export function createVoicePillClearance() {
  const source = { latest: NO_COMPOSER };
  return {
    report: (change: Partial<ComposerClearance>) => {
      source.latest = { ...source.latest, ...change };
      if (shown === source) notify();
    },
    /** Call when the screen takes focus; the returned function ends it. */
    show: () => {
      shown = source;
      notify();
      return () => {
        // The next screen can take focus before this one gives it up.
        if (shown !== source) return;
        shown = null;
        notify();
      };
    },
  };
}

export type VoicePillClearance = ReturnType<typeof createVoicePillClearance>;

export function useShownComposerClearance(): ComposerClearance {
  return useSyncExternalStore(subscribe, () => shown?.latest ?? NO_COMPOSER);
}
