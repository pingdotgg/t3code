interface AltMenuKeyInput {
  readonly type: string;
  readonly key: string;
  readonly code: string;
  readonly control: boolean;
  readonly shift: boolean;
  readonly meta: boolean;
  readonly isAutoRepeat: boolean;
}

// A hidden title bar also hides the menu bar Alt would reveal off macOS, so a lone Alt tap
// opens the application menu instead. Any other key held with Alt, before or during, is a chord.
export function makeAltMenuTap(open: () => void, onArmedChange?: (armed: boolean) => void) {
  const held = new Set<string>();
  let armedCode: string | null = null;
  const setArmed = (next: string | null) => {
    const wasArmed = armedCode !== null;
    armedCode = next;
    const isArmed = armedCode !== null;
    if (isArmed !== wasArmed) onArmedChange?.(isArmed);
  };
  return {
    isArmed() {
      return armedCode !== null;
    },
    onKey(input: AltMenuKeyInput) {
      if (input.type === "keyDown") {
        if (input.isAutoRepeat) return;
        const loneAlt =
          input.key === "Alt" && held.size === 0 && !input.control && !input.shift && !input.meta;
        setArmed(loneAlt ? input.code : null);
        held.add(input.code);
        return;
      }
      if (input.type !== "keyUp") return;
      held.delete(input.code);
      if (input.code === armedCode) {
        setArmed(null);
        open();
      }
    },
    disarm() {
      setArmed(null);
    },
    // Key releases that happen while unfocused never arrive.
    reset() {
      setArmed(null);
      held.clear();
    },
  };
}
