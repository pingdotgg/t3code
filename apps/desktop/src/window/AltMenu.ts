export interface AltMenuKeyInput {
  readonly type: string;
  readonly key: string;
  readonly code: string;
  readonly control: boolean;
  readonly shift: boolean;
  readonly meta: boolean;
  readonly isAutoRepeat: boolean;
}

// A hidden title bar also hides the menu bar that Alt reveals on Windows and Linux,
// so a lone Alt tap opens the application menu instead.
export function makeAltMenuTap(open: () => void) {
  let armedCode: string | null = null;
  return {
    onKey(input: AltMenuKeyInput) {
      if (input.type === "keyDown") {
        if (input.isAutoRepeat && input.code === armedCode) return;
        const loneAlt =
          input.key === "Alt" &&
          !input.isAutoRepeat &&
          !input.control &&
          !input.shift &&
          !input.meta;
        // Any second key, including the other Alt (SnapShot's "Alt + Alt"), disarms the tap.
        armedCode = armedCode === null && loneAlt ? input.code : null;
        return;
      }
      if (input.type === "keyUp" && input.key === "Alt" && input.code === armedCode) {
        armedCode = null;
        open();
      }
    },
    cancel() {
      armedCode = null;
    },
  };
}
