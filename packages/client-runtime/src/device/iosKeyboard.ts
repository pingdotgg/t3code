import { isMacPlatform } from "@t3tools/shared/keybindingMatching";
import type { KeyboardLayout, LayoutKey } from "./keyboardLayout.ts";

const FIRST_MODIFIER = 0xe0;
const SHIFT = 0xe1;
const OPTION = 0xe2;
const RIGHT_SIDE = 4;

const isNamedKey = (key: string) => /^[A-Z][A-Za-z0-9]+$/.test(key);
const isSameKey = (a: LayoutKey, b: LayoutKey) =>
  a.usage === b.usage && a.shift === b.shift && a.option === b.option;

/**
 * Turns browser key events into the HID key presses of an iOS simulator's hardware keyboard.
 * iOS reads those by position with its own layout, so a character that sits elsewhere on the
 * simulator's layout is pressed there instead. Without a layout every key goes by position.
 */
export function createIosKeyboard(send: (type: "down" | "up", usage: number) => void) {
  const heldModifiers = new Set<number>();
  /** Keys that are held down, by `event.code`. The others were pressed and released. */
  const downByCode = new Map<string, number>();
  // A dead key types nothing until the next key. "simulator": it went to the simulator, which
  // combines it itself. "browser": the simulator's layout has no dead key there, so it is held
  // back until the next key shows whether the browser put the accent on that key's character.
  let deadKey: {
    readonly owner: "simulator" | "browser";
    readonly key: LayoutKey | null;
  } | null = null;

  /** Presses and releases a key with the modifiers it needs, whatever the user holds. */
  const tap = (key: LayoutKey) => {
    const changes: Array<readonly ["down" | "up", number]> = [];
    for (const usage of heldModifiers) {
      const left = usage >= FIRST_MODIFIER + RIGHT_SIDE ? usage - RIGHT_SIDE : usage;
      if (!(left === SHIFT && key.shift) && !(left === OPTION && key.option))
        changes.push(["up", usage]);
    }
    for (const [left, isWanted] of [
      [SHIFT, key.shift],
      [OPTION, key.option],
    ] as const)
      if (isWanted && !heldModifiers.has(left) && !heldModifiers.has(left + RIGHT_SIDE))
        changes.push(["down", left]);
    for (const [type, usage] of changes) send(type, usage);
    send("down", key.usage);
    send("up", key.usage);
    for (const [type, usage] of [...changes].reverse())
      send(type === "down" ? "up" : "down", usage);
  };

  /** The held-back dead key, if any, which this takes. */
  const takeBrowserDeadKey = () => {
    const pending = deadKey?.owner === "browser" ? deadKey.key : null;
    if (deadKey?.owner === "browser") deadKey = null;
    return pending;
  };

  /**
   * The keys to press and release for the event. A number is a key to hold down instead, and null
   * is the event's own key. A held-back dead key that the event does not use is pressed first, by
   * position: the browser does not say which accent it is.
   */
  const translate = (
    event: KeyboardEvent,
    usage: number | null,
    layout: KeyboardLayout,
  ): ReadonlyArray<LayoutKey> | number | null => {
    const isAltGraph = event.getModifierState("AltGraph");
    const position =
      usage === null ? null : { usage, shift: event.shiftKey, option: event.altKey || isAltGraph };
    if (event.key === "Dead") {
      // A second dead key types both accents.
      const first = takeBrowserDeadKey();
      if (first) return position ? [first, position] : [first];
      if (position && layout.isDeadKey(position)) {
        deadKey = { owner: "simulator", key: position };
        return null;
      }
      deadKey = { owner: "browser", key: position };
      return [];
    }
    if (isNamedKey(event.key)) {
      if (usage === null) return null;
      const heldBack = takeBrowserDeadKey();
      deadKey = null;
      if (!heldBack) return null;
      // The browser drops its accent on these keys, and the simulator never got one to drop.
      if (event.key === "Backspace" || event.key === "Escape") return [];
      tap(heldBack);
      return null;
    }
    const heldBack = takeBrowserDeadKey();
    const pending = deadKey;
    deadKey = null;
    // A bare letter, digit or space: the browser did not combine the accent with it.
    if (heldBack && /^[a-z0-9 ]$/i.test(event.key)) tap(heldBack);
    // The keypad and Space type the same everywhere, and Shift+Space scrolls.
    if (event.code.startsWith("Numpad") || event.key === " " || event.key === "") return null;
    // Option types characters on Apple keyboards, as AltGr does elsewhere, where it reports Ctrl.
    const isShortcut =
      !isAltGraph &&
      (event.ctrlKey || event.metaKey || (event.altKey && !isMacPlatform(navigator.platform)));
    if (isShortcut) {
      // Shortcuts follow the letter. Digits stay by position: AZERTY reports Ctrl+1 as Ctrl+"&".
      const [key, ...others] = /^[a-z]$/i.test(event.key)
        ? layout.keysFor(event.key.toLowerCase())
        : [];
      return key && others.length === 0 && !key.shift && !key.option ? key.usage : null;
    }
    const keys: Array<LayoutKey> = [];
    for (const character of event.key) {
      const typed = layout.keysFor(character);
      if (typed.length === 0) return null;
      keys.push(...typed);
    }
    // The simulator already has the accent that the browser put on this character.
    const [first] = keys;
    if (pending?.key && first && keys.length > 1 && isSameKey(first, pending.key)) keys.shift();
    const [only, ...others] = keys;
    return only && others.length === 0 && position && isSameKey(only, position) ? null : keys;
  };

  return {
    /** Whether the layout put the key elsewhere than the event's own position. */
    keyDown: (event: KeyboardEvent, usage: number | null, layout: KeyboardLayout | null) => {
      if (usage !== null && usage >= FIRST_MODIFIER) {
        heldModifiers.add(usage);
        send("down", usage);
        return false;
      }
      const keys = (layout && translate(event, usage, layout)) ?? usage;
      const held = downByCode.get(event.code);
      if (typeof keys === "number") {
        // A repeat of a held key whose character changed, as with a modifier pressed meanwhile.
        if (held !== undefined && held !== keys) send("up", held);
        downByCode.set(event.code, keys);
        send("down", keys);
        return keys !== usage;
      }
      if (held !== undefined) send("up", held);
      downByCode.delete(event.code);
      for (const key of keys ?? []) tap(key);
      return keys !== null && keys.length > 0;
    },
    keyUp: (event: KeyboardEvent, usage: number | null) => {
      if (usage !== null && usage >= FIRST_MODIFIER) {
        heldModifiers.delete(usage);
        send("up", usage);
        return;
      }
      const held = downByCode.get(event.code);
      downByCode.delete(event.code);
      if (held !== undefined) send("up", held);
    },
  };
}
