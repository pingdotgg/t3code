import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Electron from "electron";

const PROBE_TIMEOUT = "1500 millis";

// The async clipboard API waits off the page's main thread, so a stalled owner cannot freeze it.
// One format is enough to learn whether the owner answers; plain text is the cheapest to move.
const PROBE = `(async () => {
  const [item] = await navigator.clipboard.read();
  const type = item?.types.includes("text/plain") ? "text/plain" : item?.types[0];
  if (type) await item.getType(type);
})()`;

const MODIFIER_KEYS = new Set(["Control", "Shift", "Alt", "AltGraph", "Meta"]);

/**
 * False only when the clipboard owner stays silent. A read the page refuses, or a clipboard the
 * async API cannot see (copied files), says nothing about the owner and counts as an answer.
 */
export const clipboardOwnerAnswers = (contents: Electron.WebContents) =>
  Effect.promise(() => contents.executeJavaScript(PROBE, true).catch(() => undefined)).pipe(
    Effect.timeoutOption(PROBE_TIMEOUT),
    Effect.map(Option.isSome),
  );

function toInputEvents(input: Electron.Input): Electron.KeyboardInputEvent[] {
  const modifiers = (["control", "shift", "alt", "meta"] as const).filter((name) => input[name]);
  const keyCode = input.key === " " ? "Space" : input.key.replace(/^Arrow/, "");
  if (input.type !== "keyDown") return [{ type: "keyUp", keyCode, modifiers }];
  const events: Electron.KeyboardInputEvent[] = [
    {
      type: "rawKeyDown",
      keyCode,
      modifiers: input.isAutoRepeat ? [...modifiers, "isautorepeat"] : modifiers,
    },
  ];
  const text = input.key === "Enter" ? "\r" : [...input.key].length === 1 ? input.key : "";
  // Electron derives no text from a key code, so typed text needs its own event.
  if (text && !input.control && !input.meta) {
    events.push({ type: "char", keyCode: text, modifiers });
  }
  return events;
}

/**
 * Chromium's paste reads the Wayland clipboard synchronously and with no timeout, so an owner that
 * stopped answering freezes the page. This holds Ctrl+V, and the keys typed after it, until
 * `ownerAnswers` settles, then sends them on in order. A silent owner loses only the paste.
 *
 * Returns the `before-input-event` filter: true means the key is held and must not be handled yet.
 */
export function makeWaylandPasteGate(
  contents: Electron.WebContents,
  ownerAnswers: () => Promise<boolean>,
) {
  let held: Electron.Input[] | undefined;
  let replaying = false;
  return (event: Electron.Event, input: Electron.Input): boolean => {
    if (replaying) return false;
    if (held !== undefined) {
      // A modifier alone changes nothing in the page, and holding it would only delay its release.
      if (MODIFIER_KEYS.has(input.key)) return false;
      event.preventDefault();
      held.push(input);
      return true;
    }
    const paste =
      input.type === "keyDown" &&
      input.control &&
      !input.alt &&
      !input.meta &&
      input.key.toLowerCase() === "v";
    if (!paste) return false;
    event.preventDefault();
    const keys = (held = [input]);
    void ownerAnswers().then((answers) => {
      held = undefined;
      if (contents.isDestroyed()) return;
      replaying = true;
      try {
        for (const key of answers ? keys : keys.slice(1)) {
          for (const inputEvent of toInputEvents(key)) contents.sendInputEvent(inputEvent);
        }
      } finally {
        replaying = false;
      }
    });
    return true;
  };
}
