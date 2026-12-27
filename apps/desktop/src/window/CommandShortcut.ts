import type { DesktopCommandShortcut } from "@t3tools/contracts/ipc";
import type { Input, WebContents } from "electron";

const MODIFIER_KEYS = new Set(["Meta", "Control", "Shift", "Alt"]);

/**
 * macOS sends no key-up for a key released while Command is held, so the shortcut ends when the
 * last Command key is released. Reports the last key pressed during that hold.
 */
export function trackCommandShortcut(
  contents: Pick<WebContents, "on">,
  onRelease: (shortcut: DesktopCommandShortcut) => void,
) {
  let pressed: DesktopCommandShortcut | null = null;
  contents.on("before-input-event", (_event, input: Input) => {
    if (input.type === "keyDown") {
      pressed =
        input.meta && !MODIFIER_KEYS.has(input.key)
          ? {
              key: input.key,
              code: input.code,
              metaKey: true,
              ctrlKey: input.control,
              shiftKey: input.shift,
              altKey: input.alt,
            }
          : null;
      return;
    }
    if (input.type !== "keyUp" || input.key !== "Meta" || input.meta || !pressed) return;
    const shortcut = pressed;
    pressed = null;
    onRelease(shortcut);
  });
  contents.on("blur", () => {
    pressed = null;
  });
}
