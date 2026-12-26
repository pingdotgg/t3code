interface TypedAddress {
  text: string;
  submitted: boolean;
}

const held = new WeakMap<Window, TypedAddress>();

/**
 * Keeps what the user types between asking for a browser tab and its address bar taking focus.
 * Those keys would otherwise reach the message box, where Enter sends them to the agent.
 * Gives up once `isWaiting` is false, on a click, or on a key that is not text.
 */
export function holdTypedAddress(view: Window, isWaiting: () => boolean): () => void {
  const typed: TypedAddress = { text: "", submitted: false };
  const stop = () => {
    if (held.get(view) === typed) held.delete(view);
    view.removeEventListener("keydown", onKeyDown, true);
    view.removeEventListener("pointerdown", stop, true);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (held.get(view) !== typed || !isWaiting()) return stop();
    const { key } = event;
    if (key === "Shift" || key === "CapsLock" || key === "AltGraph") {
      // Any key that reaches the document cancels the pending focus request.
      event.stopPropagation();
      return;
    }
    const chord =
      (event.ctrlKey || event.metaKey || event.altKey) && !event.getModifierState("AltGraph");
    const isText = key.length === 1;
    if (chord || event.isComposing || !(isText || key === "Backspace" || key === "Enter")) {
      return stop();
    }
    event.preventDefault();
    event.stopPropagation();
    // A repeat is the held-down shortcut that opened the tab.
    if (typed.submitted || event.repeat) return;
    if (isText) typed.text += key;
    else if (key === "Backspace") typed.text = typed.text.slice(0, -1);
    else typed.submitted = typed.text.trim().length > 0;
  };
  held.set(view, typed);
  view.addEventListener("keydown", onKeyDown, true);
  view.addEventListener("pointerdown", stop, true);
  return stop;
}

/** Listeners that were on the window first leave plain keys alone while this is true. */
export const isHoldingTypedAddress = (view: Window | null) => view !== null && held.has(view);

/** Hands the held text to the address bar that just took focus, and stops holding. */
export function takeTypedAddress(view: Window | null): Readonly<TypedAddress> | null {
  const typed = view === null ? undefined : held.get(view);
  if (view === null || typed === undefined) return null;
  held.delete(view);
  return typed.text.length > 0 ? typed : null;
}
