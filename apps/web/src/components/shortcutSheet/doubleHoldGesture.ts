import { normalizeModifierKey } from "../../shortcutModifierState";

const TAP_MS = 300;
const BETWEEN_PRESSES_MS = 400;
// Long enough that pausing before the C of Ctrl+C does not open the sheet.
const HOLD_MS = 400;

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
  /** The modifier was let go. */
  readonly onRelease: () => void;
  /** Another key, a click or a lost window ended the hold. */
  readonly onCancel: () => void;
}) {
  const otherModifier = input.modifier === "metaKey" ? "ctrlKey" : "metaKey";
  let pressed: { readonly code: string; readonly at: number } | null = null;
  let tappedAt = Number.NEGATIVE_INFINITY;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let holding = false;

  const end = (released: boolean) => {
    clearTimeout(timer);
    pressed = null;
    tappedAt = Number.NEGATIVE_INFINITY;
    if (!holding) return;
    holding = false;
    if (released) input.onRelease();
    else input.onCancel();
  };
  const reset = () => end(false);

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
      end(true);
      if (tapped) tappedAt = event.timeStamp;
    },
    /** Ends the hold as if the modifier was let go. */
    release: () => end(true),
    reset,
  };
}
