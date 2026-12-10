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
      if (input.type === "keyDown") {
        if (input.isAutoRepeat) {
          // On refocus this can be the first evidence that a key is still down.
          held.add(input.code);
          if (input.code !== armedCode) armedCode = null;
          return;
        }
        const loneAlt =
          input.key === "Alt" && held.size === 0 && !input.control && !input.shift && !input.meta;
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

const FOCUS_CHECK_WORLD_ID = 1003;
const FOCUS_CHECK_TIMEOUT_MS = 150;

// Mirrors isEditableFocused in apps/web/src/lib/editableFocus.ts, run in the page that got the tap.
const EDITABLE_FOCUS_CHECK = `(() => {
  let element = document.activeElement;
  while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
  return element?.closest('input,textarea,select,[contenteditable=""],[contenteditable="true"],[contenteditable="plaintext-only"],[role="textbox"]') != null;
})()`;

interface FocusCheckContents {
  executeJavaScriptInIsolatedWorld(worldId: number, scripts: { code: string }[]): Promise<unknown>;
}

// An Alt+<key> shortcut the compositor or OS keeps for another app (a dictation key, a launcher)
// reaches the window as a lone Alt tap. While a text field has focus, the menu would take the
// focus that app types or pastes into, so the tap leaves it alone there. A page that fails or
// does not answer in time counts as not typing, so the menu stays reachable.
export function isTypingInPage(
  contents: FocusCheckContents,
  timeoutMs = FOCUS_CHECK_TIMEOUT_MS,
): Promise<boolean> {
  return new Promise((resolve) => {
    const timeout = AbortSignal.timeout(timeoutMs);
    const onTimeout = () => resolve(false);
    timeout.addEventListener("abort", onTimeout, { once: true });
    contents
      .executeJavaScriptInIsolatedWorld(FOCUS_CHECK_WORLD_ID, [{ code: EDITABLE_FOCUS_CHECK }])
      .then(
        (typing) => resolve(typing === true),
        () => resolve(false),
      )
      .finally(() => timeout.removeEventListener("abort", onTimeout));
  });
}
