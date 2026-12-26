import { useSyncExternalStore } from "react";
import { isEditableFocused } from "./lib/editableFocus";

interface ShortcutModifierState {
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

const EMPTY_SHORTCUT_MODIFIER_STATE: ShortcutModifierState = {
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
};

function areShortcutModifierStatesEqual(
  left: ShortcutModifierState,
  right: ShortcutModifierState,
): boolean {
  return (
    left.metaKey === right.metaKey &&
    left.ctrlKey === right.ctrlKey &&
    left.altKey === right.altKey &&
    left.shiftKey === right.shiftKey
  );
}

function createShortcutModifierStore(ignoreEditable: boolean) {
  let state = EMPTY_SHORTCUT_MODIFIER_STATE;
  const listeners = new Set<() => void>();
  let stopTracking: (() => void) | null = null;
  const heldModifierCodes = new Map<string, keyof ShortcutModifierState>();

  const updateState = (next: ShortcutModifierState) => {
    if (areShortcutModifierStatesEqual(state, next)) return;
    if (ignoreEditable && next.shiftKey !== state.shiftKey) {
      if (next.shiftKey) {
        window.addEventListener("pointermove", onPointer, true);
        window.addEventListener("pointerdown", onPointer, true);
      } else {
        stopTrackingPointer();
      }
    }
    state = next;
    for (const listener of listeners) listener();
  };
  // Dictation tools can omit Meta keyup after synthetic paste, leaving jump hints stuck.
  const onResetEvent = () => {
    heldModifierCodes.clear();
    updateState(EMPTY_SHORTCUT_MODIFIER_STATE);
  };
  // A missed Shift release can leave immediate PR actions visible until the next key.
  const onPointer = (event: PointerEvent) => {
    if (!event.shiftKey) syncModifiers(event, null);
  };
  const stopTrackingPointer = () => {
    window.removeEventListener("pointermove", onPointer, true);
    window.removeEventListener("pointerdown", onPointer, true);
  };
  const onKeyboardEvent = (event: KeyboardEvent) => {
    const modifier = normalizeModifierKey(event.key);
    if (!modifier && heldModifierCodes.size === 0) return;
    if (ignoreEditable && isEditableFocused(event.target)) return onResetEvent();

    if (modifier) {
      const code = event.code || modifier;
      if (event.type === "keydown") heldModifierCodes.set(code, modifier);
      else heldModifierCodes.delete(code);
    }
    syncModifiers(event, modifier);
  };
  const syncModifiers = (
    event: KeyboardEvent | PointerEvent,
    modifier: keyof ShortcutModifierState | null,
  ) => {
    // Releasing one Shift can report both up. Trust the physical keys for the
    // modifier that changed, and use other flags only to clear missed releases.
    const next = { ...EMPTY_SHORTCUT_MODIFIER_STATE };
    for (const [code, held] of heldModifierCodes) {
      if (held === modifier || event[held]) next[held] = true;
      else heldModifierCodes.delete(code);
    }
    updateState(next);
  };
  const onFocus = (event: FocusEvent) => {
    if (ignoreEditable && isEditableFocused(event.target)) onResetEvent();
  };
  const onMacCommandReset = () => {
    if (!state.metaKey) return;
    for (const [code, modifier] of heldModifierCodes) {
      if (modifier === "metaKey") heldModifierCodes.delete(code);
    }
    updateState({ ...state, metaKey: false });
  };
  const startTracking = () => {
    const unsubscribeMacCommandReset = window.desktopBridge?.onMacCommandReset?.(onMacCommandReset);
    window.addEventListener("focusin", onFocus);
    window.addEventListener("keydown", onKeyboardEvent, true);
    window.addEventListener("keyup", onKeyboardEvent, true);
    window.addEventListener("paste", onResetEvent, true);
    window.addEventListener("blur", onResetEvent);
    return () => {
      unsubscribeMacCommandReset?.();
      window.removeEventListener("focusin", onFocus);
      window.removeEventListener("keydown", onKeyboardEvent, true);
      window.removeEventListener("keyup", onKeyboardEvent, true);
      window.removeEventListener("paste", onResetEvent, true);
      window.removeEventListener("blur", onResetEvent);
      stopTrackingPointer();
      heldModifierCodes.clear();
      state = EMPTY_SHORTCUT_MODIFIER_STATE;
    };
  };

  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      stopTracking ??= startTracking();
      return () => {
        listeners.delete(listener);
        if (listeners.size > 0) return;
        stopTracking?.();
        stopTracking = null;
      };
    },
    getSnapshot: () => state,
  };
}

/** Shared by every subscriber; read it from a snapshot to re-render only when a derived value changes. */
export const shortcutModifierStore = createShortcutModifierStore(false);
const editableIgnoringShortcutModifierStore = createShortcutModifierStore(true);

export function useShortcutModifierState(ignoreEditable = false): ShortcutModifierState {
  const store = ignoreEditable ? editableIgnoringShortcutModifierStore : shortcutModifierStore;
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

export function normalizeModifierKey(key: string): keyof ShortcutModifierState | null {
  switch (key) {
    case "Meta":
    case "OS":
    case "Command":
      return "metaKey";
    case "Control":
      return "ctrlKey";
    case "Alt":
    case "Option":
      return "altKey";
    case "Shift":
      return "shiftKey";
    default:
      return null;
  }
}
