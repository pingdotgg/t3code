// oxlint-disable effecttsgo/global-timers -- Synchronous before-input-event handler; key events must be timed and the watchdog scheduled outside any Effect runtime.

import type { QuitShortcutHintEvent } from "@t3tools/contracts/ipc";
import type { QuitConfirmationMode } from "@t3tools/contracts/settings";
import { resolveEventKeys } from "@t3tools/shared/keybindingMatching";

export const QUIT_HOLD_DURATION_MS = 1200;
export const QUIT_DOUBLE_PRESS_MS = 500;
// An auto-repeat keydown or the system key state proves the hold: macOS drops a letter keyUp
// while Command is down, so a release-based timer would quit anyway. Once held, quitting waits
// for Q keyUp or a quiet grace period so trailing repeats cannot reach the next app.
const QUIT_HOLD_RELEASE_GRACE_MS = 600;
// A slow repeat rate can exceed the fixed grace. Waiting for two observed
// cadences keeps the timer behind the next repeat without slowing normal rates.
const QUIT_HOLD_REPEAT_CADENCE_MULTIPLIER = 2;

export interface QuitHoldKeyInput {
  readonly type: string;
  readonly key: string;
  readonly code: string;
  readonly meta: boolean;
  readonly control: boolean;
  readonly alt: boolean;
  readonly shift: boolean;
  readonly isAutoRepeat: boolean;
}

export interface QuitShortcutOptions {
  readonly platform: NodeJS.Platform;
  readonly getMode: () => Promise<QuitConfirmationMode>;
  /** Starts at a press; the result says whether the key has stayed down since. */
  readonly watchKeyHold?: (() => () => boolean) | undefined;
  readonly notify: (event: QuitShortcutHintEvent) => void;
  readonly concealWindow: () => void;
  readonly quit: () => void;
}

export function makeQuitShortcutHandler(
  options: QuitShortcutOptions,
): (event: { preventDefault: () => void }, input: QuitHoldKeyInput) => void {
  const modifierKey = options.platform === "darwin" ? "meta" : "control";
  let watchdog: NodeJS.Timeout | undefined;
  let holding = false;
  let mode: QuitConfirmationMode | undefined;
  let notified = false;
  let armed = false;
  let quitOnRelease = false;
  let heldSince = 0;
  let isStillHeld = () => false;
  let lastPressAt: number | undefined;
  let lastRepeatAt = 0;
  let repeatCadenceMs = 0;
  // A key release must not invalidate a pending direct-mode read; only superseding/cancelled presses do.
  let generation = 0;

  const clearWatchdog = () => {
    if (watchdog !== undefined) {
      clearTimeout(watchdog);
      watchdog = undefined;
    }
  };

  const release = (cancelPendingMode = true, keepDoublePressHint = false) => {
    if (cancelPendingMode) generation += 1;
    if (!holding && !notified) return;
    const keepHint = keepDoublePressHint && mode === "double-click" && notified;
    holding = false;
    armed = false;
    quitOnRelease = false;
    lastRepeatAt = 0;
    repeatCadenceMs = 0;
    if (keepHint) return;

    mode = undefined;
    clearWatchdog();
    if (notified) {
      notified = false;
      options.notify({ state: "up" });
    }
  };

  const quitNow = () => {
    release();
    lastPressAt = undefined;
    options.quit();
  };

  const quitAfterQuietPeriod = () => {
    clearWatchdog();
    const quietPeriodMs = Math.max(
      QUIT_HOLD_RELEASE_GRACE_MS,
      repeatCadenceMs * QUIT_HOLD_REPEAT_CADENCE_MULTIPLIER,
    );
    watchdog = setTimeout(() => {
      if (isStillHeld()) quitAfterQuietPeriod();
      else quitNow();
    }, quietPeriodMs);
  };

  const completeHold = () => {
    armed = false;
    quitOnRelease = true;
    options.concealWindow();
    quitAfterQuietPeriod();
  };

  return (event, input) => {
    const key = input.key.toLowerCase();
    // A non-Latin letter falls back to its physical key, as the menu's quit accelerator does.
    // Punctuation on the Q key (Dvorak's ') does not.
    const isQ =
      /^\p{L}$/u.test(input.key) &&
      resolveEventKeys({
        key: input.key,
        code: input.code,
        metaKey: input.meta,
        ctrlKey: input.control,
        shiftKey: input.shift,
        altKey: input.alt,
      }).has("q");
    if (input.type === "keyUp") {
      if (isQ) {
        const shouldQuit = quitOnRelease;
        release(false, true);
        if (shouldQuit) options.quit();
      } else if (key === modifierKey) {
        if (!quitOnRelease) {
          release(false, true);
        } else {
          quitAfterQuietPeriod();
        }
      }
      return;
    }
    if (input.type !== "keyDown") return;

    const modifierDown = options.platform === "darwin" ? input.meta : input.control;
    const extraModifierDown =
      (options.platform === "darwin" ? input.control : input.meta) || input.alt || input.shift;
    // Some Macs deliver repeats as ordinary keydowns.
    const isRepeat =
      modifierDown &&
      !extraModifierDown &&
      isQ &&
      (input.isAutoRepeat || (mode === "hold" && holding && isStillHeld()));
    if (isRepeat) {
      const now = performance.now();
      repeatCadenceMs = now - (lastRepeatAt === 0 ? heldSince : lastRepeatAt);
      lastRepeatAt = now;
    }
    if (quitOnRelease) {
      event.preventDefault();
      if (isQ) quitAfterQuietPeriod();
      return;
    }

    if (!modifierDown || extraModifierDown || !isQ) {
      if (key === modifierKey && !extraModifierDown) return;

      // release() also runs on fresh keydown after a missing macOS keyUp.
      if (!input.isAutoRepeat) {
        lastPressAt = undefined;
        release();
      }
      return;
    }

    event.preventDefault();

    if (isRepeat) {
      if (mode === "hold" && armed && performance.now() - heldSince >= QUIT_HOLD_DURATION_MS) {
        completeHold();
      }
      return;
    }

    const now = performance.now();
    const previousPressAt = lastPressAt;
    const previousMode = mode;
    const isDoublePress =
      previousPressAt !== undefined && now - previousPressAt <= QUIT_DOUBLE_PRESS_MS;
    lastPressAt = now;
    if (holding || notified) release();

    generation += 1;
    if (isDoublePress && previousMode === "double-click") {
      quitNow();
      return;
    }

    const pressGeneration = generation;
    holding = true;
    heldSince = now;
    isStillHeld = options.watchKeyHold?.() ?? (() => false);
    void options.getMode().then(
      (resolvedMode) => {
        if (generation !== pressGeneration) return;
        if (resolvedMode === "direct") {
          quitNow();
          return;
        }
        if (resolvedMode === "double-click") {
          if (isDoublePress) {
            quitNow();
            return;
          }
          const remainingMs = QUIT_DOUBLE_PRESS_MS - (performance.now() - now);
          if (remainingMs <= 0) {
            release();
            return;
          }
          mode = resolvedMode;
          notified = true;
          options.notify({ state: "down", mode: resolvedMode });
          watchdog = setTimeout(release, remainingMs);
          return;
        }

        if (!holding) return;

        mode = resolvedMode;
        notified = true;
        options.notify({ state: "down", mode: resolvedMode });

        armed = true;
        watchdog = setTimeout(() => {
          if (isStillHeld()) completeHold();
          else watchdog = setTimeout(release, QUIT_HOLD_RELEASE_GRACE_MS);
        }, QUIT_HOLD_DURATION_MS);
      },
      () => {
        if (generation !== pressGeneration) return;
        quitNow();
      },
    );
  };
}
