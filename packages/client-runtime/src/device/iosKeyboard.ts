import { isMacPlatform } from "@t3tools/shared/keybindingMatching";
import type { KeyboardLayout, LayoutKey } from "./keyboardLayout.ts";

const CONTROL = 0xe0;
const SHIFT = 0xe1;
const OPTION = 0xe2;
const COMMAND = 0xe3;
const RIGHT_SIDE = 4;

export const isModifierUsage = (usage: number | null): usage is number =>
  usage !== null && usage >= CONTROL;

const isAltGraph = (event: KeyboardEvent) => event.getModifierState("AltGraph");

/** False for named keys like "Enter". One key can type two characters, as in "^b". */
export const isTypedText = (key: string) => key !== "" && !/^[A-Z]\w+$/.test(key);

/** Whether the modifiers make a shortcut. AltGr, which can report Ctrl, and Option type text. */
export const isKeyChord = (event: KeyboardEvent) =>
  !isAltGraph(event) &&
  (event.ctrlKey ||
    event.metaKey ||
    (event.altKey && !isMacPlatform(navigator.platform) && /^[a-z0-9]$/i.test(event.key)));

const heldModifierFlags = (event: KeyboardEvent) =>
  [
    [CONTROL, event.ctrlKey && !isAltGraph(event)],
    [SHIFT, event.shiftKey],
    [OPTION, event.altKey || isAltGraph(event)],
    [COMMAND, event.metaKey],
  ] as const;

/** The keys for the event's character, or an empty list when its own position is the best match. */
const characterKeys = (
  event: KeyboardEvent,
  character: string,
  layout: KeyboardLayout,
): ReadonlyArray<LayoutKey> => {
  // The keypad types the same digits everywhere, but its decimal key is a comma on some layouts.
  if (event.code.startsWith("Numpad") && character !== ",") return [];
  // Shift+Space scrolls up, so Space keeps its modifiers.
  if (event.code === "Space" && character === " ") return [];
  if (!isKeyChord(event))
    return isTypedText(character) ? [...character].flatMap((typed) => layout.keysFor(typed)) : [];
  // Shortcuts name digits by position: AZERTY reports Ctrl+1 as Ctrl+"&".
  if (event.code.startsWith("Digit")) return [];
  const isLetter = /^[a-z]$/i.test(character);
  const keys = layout.keysFor(isLetter ? character.toLowerCase() : character);
  const [key] = keys;
  if (!key || keys.length > 1) return [];
  return isLetter || (!key.option && key.shift === event.shiftKey) ? keys : [];
};

/** Whether the layout sends the event's own key and modifiers, as an unknown layout would. */
export const isTypedByPosition = (
  event: KeyboardEvent,
  usage: number | null,
  layout: KeyboardLayout,
) => {
  const [key, ...others] = characterKeys(event, event.key, layout);
  if (!key) return true;
  if (others.length > 0 || key.usage !== usage) return false;
  return (
    isKeyChord(event) ||
    (key.shift === event.shiftKey && key.option === (event.altKey || isAltGraph(event)))
  );
};

/** Turns browser key events into the HID key presses of the simulator's hardware keyboard. */
export function createIosKeyboard(
  send: (type: "down" | "up", usage: number) => void,
  isOpen: () => boolean,
) {
  const held = new Set<number>();
  const pressed = new Map<string, number>();
  // Differs from what the user holds while a character needs other modifiers on the simulator's
  // layout, or while input is closed.
  const down = new Set<number>();

  const press = (usage: number) => {
    down.add(usage);
    send("down", usage);
  };
  const release = (usage: number) => {
    down.delete(usage);
    send("up", usage);
  };
  const setModifiers = (wanted: ReadonlySet<number>) => {
    if (!isOpen()) return;
    for (const usage of down) if (isModifierUsage(usage) && !wanted.has(usage)) release(usage);
    for (const usage of wanted) if (!down.has(usage)) press(usage);
  };
  /** Follows a modifier the user pressed or released, by updating `held` first. */
  const changeHeld = (change: () => void) => {
    // A key down with other modifiers than the user's would repeat as another character.
    const isTranslated =
      [...down].some((usage) => isModifierUsage(usage) && !held.has(usage)) ||
      [...held].some((usage) => !down.has(usage));
    change();
    if (isTranslated) pressed.clear();
    releaseUnpressed();
    setModifiers(held);
  };
  const releaseUnpressed = () => {
    if (!isOpen()) return;
    const wanted = new Set(pressed.values());
    for (const usage of down) if (!isModifierUsage(usage) && !wanted.has(usage)) release(usage);
  };
  // A modifier's own events can be missing, for example when it went down before the panel had
  // focus, so every key press brings the held modifiers in line with its flags.
  const syncHeld = (event: KeyboardEvent) => {
    for (const [left, isHeld] of heldModifierFlags(event)) {
      const right = left + RIGHT_SIDE;
      if (!isHeld) {
        held.delete(left);
        held.delete(right);
      } else if (!held.has(left) && !held.has(right)) held.add(left);
    }
  };
  const modifiersFor = (key: LayoutKey) => {
    const sides = (left: number) => {
      const current = [left, left + RIGHT_SIDE].filter((usage) => held.has(usage));
      return current.length > 0 ? current : [left];
    };
    return new Set([...(key.shift ? sides(SHIFT) : []), ...(key.option ? sides(OPTION) : [])]);
  };
  /** A key that another browser key already holds down types nothing until it goes up. */
  const releaseRepeated = (usage: number) => {
    if (down.has(usage)) release(usage);
  };
  const tap = (usage: number, modifiers: ReadonlySet<number>) => {
    releaseRepeated(usage);
    releaseUnpressed();
    setModifiers(modifiers);
    press(usage);
    releaseUnpressed();
  };

  return {
    /** `layout` is null when keys must go by position. */
    keyDown: (
      event: KeyboardEvent,
      usage: number | null,
      character: string,
      layout: KeyboardLayout | null,
    ) => {
      if (isModifierUsage(usage)) {
        changeHeld(() => held.add(usage));
        return;
      }
      if (!isOpen()) return;
      // iOS does not repeat characters. After an accent, the browser repeats it or its bare letter.
      if (event.repeat && isTypedText(character) && !pressed.has(event.code)) return;
      syncHeld(event);
      const keys = layout === null ? [] : characterKeys(event, character, layout);
      const chord = isKeyChord(event);
      const strokes =
        keys.length > 0
          ? keys.map((key) => ({ usage: key.usage, modifiers: chord ? held : modifiersFor(key) }))
          : usage === null
            ? []
            : [{ usage, modifiers: held }];
      const [stroke] = strokes;
      // macOS browsers fire no keyup for a key pressed while Cmd is held.
      if (!stroke || strokes.length > 1 || event.metaKey) {
        pressed.delete(event.code);
        for (const { usage, modifiers } of strokes) tap(usage, modifiers);
        setModifiers(held);
        return;
      }
      if (pressed.get(event.code) !== stroke.usage) releaseRepeated(stroke.usage);
      pressed.set(event.code, stroke.usage);
      releaseUnpressed();
      setModifiers(stroke.modifiers);
      press(stroke.usage);
    },
    typeText: (text: string, layout: KeyboardLayout) => {
      if (!isOpen()) return;
      for (const character of text)
        for (const key of layout.keysFor(character)) tap(key.usage, modifiersFor(key));
      setModifiers(held);
    },
    keyUp: (event: KeyboardEvent, usage: number | null) => {
      if (isModifierUsage(usage)) {
        const left = usage >= CONTROL + RIGHT_SIDE ? usage - RIGHT_SIDE : usage;
        const other = usage === left ? left + RIGHT_SIDE : left;
        const flags = new Map<number, boolean>(heldModifierFlags(event));
        changeHeld(() => {
          held.delete(usage);
          if (!flags.get(left)) held.delete(other);
        });
        return;
      }
      pressed.delete(event.code);
      releaseUnpressed();
      setModifiers(held);
    },
    /** Releases every key, for when the panel stops getting key events. */
    releaseAll: () => {
      pressed.clear();
      held.clear();
      releaseUnpressed();
      setModifiers(held);
    },
    /** Releases what went up while input was closed. */
    reopen: () => {
      pressed.clear();
      for (const usage of down) release(usage);
      setModifiers(held);
    },
  };
}
