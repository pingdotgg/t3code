// Pointer and Enter events only expose shiftKey. Remember which physical key set it,
// per window, even while the quick-reply bar is collapsed.
const shifts = new WeakMap<
  Window,
  { left: boolean; right: boolean; users: number; stop: () => void }
>();

export function trackQuoteShift(view: Window) {
  let keys = shifts.get(view);
  if (!keys) {
    const state = { left: false, right: false, users: 0, stop };
    function update(event: KeyboardEvent) {
      if (event.key !== "Shift") return;
      const right = event.code === "ShiftRight" || event.location === 2;
      state[right ? "right" : "left"] = event.type === "keydown";
    }
    function reset() {
      state.left = state.right = false;
    }
    function stop() {
      view.removeEventListener("keydown", update, true);
      view.removeEventListener("keyup", update, true);
      view.removeEventListener("blur", reset);
      shifts.delete(view);
    }
    view.addEventListener("keydown", update, true);
    view.addEventListener("keyup", update, true);
    view.addEventListener("blur", reset);
    shifts.set(view, state);
    keys = state;
  }
  const active = keys;
  active.users++;
  return () => {
    if (--active.users === 0) active.stop();
  };
}

export function quoteShift(view: Window, event: { shiftKey: boolean }) {
  const keys = shifts.get(view);
  return event.shiftKey && (!keys?.right || keys.left);
}
