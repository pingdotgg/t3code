import { useSyncExternalStore } from "react";
import { useOwnerWindow } from "./lib/ownerWindow";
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

function createShortcutModifierStore(ignoreEditable: boolean, view: Window = globalThis.window) {
  let state = EMPTY_SHORTCUT_MODIFIER_STATE;
  const listeners = new Set<() => void>();
  let stopTracking: (() => void) | null = null;
  const heldModifierCodes = new Map<string, keyof ShortcutModifierState>();

  const updateState = (next: ShortcutModifierState) => {
    if (areShortcutModifierStatesEqual(state, next)) return;
    if (ignoreEditable && next.shiftKey !== state.shiftKey) {
      if (next.shiftKey) {
        view.addEventListener("pointermove", onPointer, true);
        view.addEventListener("pointerdown", onPointer, true);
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
    view.removeEventListener("pointermove", onPointer, true);
    view.removeEventListener("pointerdown", onPointer, true);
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
    view.addEventListener("focusin", onFocus);
    view.addEventListener("keydown", onKeyboardEvent, true);
    view.addEventListener("keyup", onKeyboardEvent, true);
    view.addEventListener("paste", onResetEvent, true);
    view.addEventListener("blur", onResetEvent);
    return () => {
      unsubscribeMacCommandReset?.();
      view.removeEventListener("focusin", onFocus);
      view.removeEventListener("keydown", onKeyboardEvent, true);
      view.removeEventListener("keyup", onKeyboardEvent, true);
      view.removeEventListener("paste", onResetEvent, true);
      view.removeEventListener("blur", onResetEvent);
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

const popoutStores = new WeakMap<Window, typeof shortcutModifierStore>();

function modifierStoreFor(view: Window) {
  if (view === window) return shortcutModifierStore;
  let store = popoutStores.get(view);
  if (!store) {
    store = createShortcutModifierStore(false, view);
    popoutStores.set(view, store);
  }
  return store;
}

export function useShiftHeld(enabled: boolean) {
  const store = modifierStoreFor(useOwnerWindow());
  return useSyncExternalStore(store.subscribe, () => enabled && store.getSnapshot().shiftKey);
}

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
