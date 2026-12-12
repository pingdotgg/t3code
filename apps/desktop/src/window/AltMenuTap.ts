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
export function makeAltMenuTap(open: () => void) {
  const held = new Set<string>();
  let armedCode: string | null = null;
  return {
    onKey(input: AltMenuKeyInput) {
      const modified = input.control || input.shift || input.meta;
      // A shortcut can consume the other key's press, leaving only its repeat or release.
      if (input.code !== armedCode || modified) armedCode = null;
      if (input.type === "keyDown") {
        if (input.isAutoRepeat) return;
        const loneAlt = input.key === "Alt" && held.size === 0 && !modified;
        armedCode = loneAlt ? input.code : null;
        held.add(input.code);
        return;
      }
      if (input.type !== "keyUp") return;
      held.delete(input.code);
      if (input.code === armedCode) {
        armedCode = null;
        open();
      }
    },
    disarm() {
      armedCode = null;
    },
    // Key releases that happen while unfocused never arrive.
    reset() {
      armedCode = null;
      held.clear();
    },
  };
}
