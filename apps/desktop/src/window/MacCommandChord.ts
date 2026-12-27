import type { DesktopCommandChord } from "@t3tools/contracts/ipc";
import type { WebContents } from "electron";

// macOS sends a page no key-up for a key released while Command is held. The app page cannot see
// a key pressed in a sandboxed frame either, so the last one pressed under Command is kept here.
let pressed: DesktopCommandChord | null = null;
let released: DesktopCommandChord | null = null;

export function trackMacCommandChord(contents: WebContents) {
  contents.on("before-input-event", (_, input) => {
    if (input.type === "keyDown") {
      released = null;
      pressed =
        input.meta && input.key !== "Meta"
          ? {
              key: input.key,
              code: input.code,
              shiftKey: input.shift,
              ctrlKey: input.control,
              altKey: input.alt,
            }
          : null;
    } else if (input.type === "keyUp" && input.key === "Meta" && !input.meta) {
      released = pressed;
      pressed = null;
    }
  });
}

/** The chord the last Command release ended, once, and only until the next key is pressed. */
export function takeMacCommandChord(): DesktopCommandChord | null {
  const chord = released;
  released = null;
  return chord;
}
