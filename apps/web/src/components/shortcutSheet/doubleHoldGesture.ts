import { normalizeModifierKey } from "../../shortcutModifierState";

const TAP_MS = 300;
const BETWEEN_PRESSES_MS = 400;
const HOLD_MS = 200;

type GestureKeyEvent = Pick<
  KeyboardEvent,
  "key" | "code" | "repeat" | "timeStamp" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey"
>;

/**
 * Tap a modifier, then press it again and hold. Any other key or a click in between is an
 * ordinary shortcut and starts the count over, so Ctrl+C twice never counts as two taps.
 */
export function createDoubleHoldGesture(input: {
  readonly modifier: "metaKey" | "ctrlKey";
  /** Returns false when nothing was shown, so the rest of the press is left alone. */
  readonly onHold: () => boolean;
  readonly onRelease: () => void;
}) {
  const otherModifier = input.modifier === "metaKey" ? "ctrlKey" : "metaKey";
  let pressed: { readonly code: string; readonly at: number } | null = null;
  let tappedAt = Number.NEGATIVE_INFINITY;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let holding = false;

  const reset = () => {
    clearTimeout(timer);
    pressed = null;
    tappedAt = Number.NEGATIVE_INFINITY;
    if (!holding) return;
    holding = false;
    input.onRelease();
  };

  return {
    keyDown: (event: GestureKeyEvent) => {
      if (event.repeat) return;
      const modifier = normalizeModifierKey(event.key);
      // Shift or Alt on top of the held key is someone reaching for a longer shortcut they just read.
      if (holding && modifier !== null) return;
      const alone =
        modifier === input.modifier &&
        !event[otherModifier] &&
        !event.altKey &&
        !event.shiftKey &&
        // The same key again means its release was missed; the other side's key is a two-key chord.
        (pressed === null || pressed.code === event.code);
      if (!alone) return reset();
      clearTimeout(timer);
      pressed = { code: event.code, at: event.timeStamp };
      if (event.timeStamp - tappedAt > BETWEEN_PRESSES_MS) return;
      timer = setTimeout(() => {
        holding = input.onHold();
      }, HOLD_MS);
    },
    keyUp: (event: GestureKeyEvent) => {
      if (normalizeModifierKey(event.key) !== input.modifier) return;
      const tapped = !holding && pressed !== null && event.timeStamp - pressed.at <= TAP_MS;
      reset();
      if (tapped) tappedAt = event.timeStamp;
    },
    reset,
  };
}
