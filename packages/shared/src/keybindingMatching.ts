import type { KeybindingShortcut } from "@t3tools/contracts";

// Matching only: the desktop preview guest bundles this file without the rest of the
// keybindings module, so it stays free of parsing, defaults, and contracts runtime code.

export interface ShortcutEventLike {
  getModifierState?: (key: "AltGraph") => boolean;
  type?: string;
  code?: string;
  key: string;
  repeat?: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

export interface ShortcutModifierStateLike {
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

export const EVENT_CODE_SHORTCUT_KEYS: Readonly<Record<string, string>> = {
  Backquote: "`",
  Backslash: "\\",
  BracketLeft: "[",
  BracketRight: "]",
  Comma: ",",
  Digit0: "0",
  Digit1: "1",
  Digit2: "2",
  Digit3: "3",
  Digit4: "4",
  Digit5: "5",
  Digit6: "6",
  Digit7: "7",
  Digit8: "8",
  Digit9: "9",
  Equal: "=",
  Minus: "-",
  Period: ".",
  Quote: "'",
  Semicolon: ";",
  Slash: "/",
};

// macOS US layout Option+letter glyphs (Option+P types "π"). Dead keys (E, I, N, U) report
// "Dead" alone, but their spacing accent when Cmd is also held (Safari's Cmd+Option+E is "´").
const US_MAC_OPTION_GLYPH_LETTERS: ReadonlyMap<string, string> = new Map([
  ["å", "a"],
  ["´", "e"],
  ["ˆ", "i"],
  ["˜", "n"],
  ["¨", "u"],
  ["∫", "b"],
  ["ç", "c"],
  ["∂", "d"],
  ["ƒ", "f"],
  ["©", "g"],
  ["˙", "h"],
  ["∆", "j"],
  ["˚", "k"],
  ["¬", "l"],
  ["µ", "m"],
  ["ø", "o"],
  ["π", "p"],
  ["œ", "q"],
  ["®", "r"],
  ["ß", "s"],
  ["†", "t"],
  ["√", "v"],
  ["∑", "w"],
  ["≈", "x"],
  ["¥", "y"],
  ["Ω", "z"],
  // macOS US layout Option+Shift+letter glyphs (dead keys E, I, N, U reuse the entries above).
  ["Å", "a"],
  ["ı", "b"],
  ["Ç", "c"],
  ["Î", "d"],
  ["Ï", "f"],
  ["˝", "g"],
  ["Ó", "h"],
  ["Ô", "j"],
  ["\uf8ff", "k"],
  ["Ò", "l"],
  ["Â", "m"],
  ["Ø", "o"],
  ["∏", "p"],
  ["Œ", "q"],
  ["‰", "r"],
  ["Í", "s"],
  ["ˇ", "t"],
  ["◊", "v"],
  ["„", "w"],
  ["˛", "x"],
  ["Á", "y"],
  ["¸", "z"],
]);

export function isMacPlatform(platform: string): boolean {
  return /mac|iphone|ipad|ipod/i.test(platform);
}

export function normalizeEventKey(key: string): string {
  const normalized = key.toLowerCase();
  if (normalized === "esc") return "escape";
  return normalized;
}

export type ShortcutKeyboardLayoutMap = Pick<ReadonlyMap<string, string>, "get">;

export function shortcutKeyFromEvent(
  event: Pick<ShortcutEventLike, "key" | "code" | "shiftKey" | "altKey">,
  keyboardLayoutMap?: ShortcutKeyboardLayoutMap,
): string {
  const layoutKey = normalizeEventKey(event.key);
  if (/^[a-z]$/.test(layoutKey)) return layoutKey;
  const mappedKey = event.code ? keyboardLayoutMap?.get(event.code)?.toLowerCase() : undefined;
  if (mappedKey && /^[a-z]$/.test(mappedKey)) return mappedKey;
  // Only the US layout's glyph at its own key: other layouts and AltGr keep their character.
  const usOptionLetter = event.altKey ? US_MAC_OPTION_GLYPH_LETTERS.get(event.key) : undefined;
  if (usOptionLetter && event.code === `Key${usOptionLetter.toUpperCase()}`) return usOptionLetter;
  // An unshifted "+" is a dedicated zoom key (German, Spanish, Nordic); Czech types it on Digit1.
  const isZoomPlus = layoutKey === "+" && !event.shiftKey && !event.altKey;
  if (isZoomPlus && !event.code?.startsWith("Digit")) return layoutKey;
  // XKB's Control transform maps Ctrl+KP_2 to NUL on Wayland, so Electron reports "Unidentified".
  // NumLock-off numpad keys report End, ArrowDown, etc. and keep those names.
  const numpadDigit =
    event.key === "Unidentified" ? event.code?.match(/^Numpad([0-9])$/)?.[1] : undefined;
  if (numpadDigit) return numpadDigit;
  const physicalKey = event.code ? EVENT_CODE_SHORTCUT_KEYS[event.code] : undefined;
  return physicalKey ?? layoutKey;
}

const SYMBOL_EVENT_CODES: ReadonlyMap<string, string> = new Map(
  Object.entries(EVENT_CODE_SHORTCUT_KEYS).map(([code, key]) => [key, code]),
);

// A custom layout can type a symbol on a letter key while the symbol's own key still types it
// ("." on KeyH and on Period). The letter key then resolves as its letter so the two stay apart.
// Dvorak's "," on KeyW has no second key, so it keeps the symbol.
export function duplicateSymbolLetterKey(
  event: Pick<ShortcutEventLike, "key" | "code">,
  keyboardLayoutMap: ShortcutKeyboardLayoutMap | undefined,
): string | undefined {
  const symbol = normalizeEventKey(event.key);
  const symbolCode = SYMBOL_EVENT_CODES.get(symbol);
  if (!symbolCode || keyboardLayoutMap?.get(symbolCode)?.toLowerCase() !== symbol) {
    return undefined;
  }
  return event.code?.match(/^Key([A-Z])$/)?.[1]?.toLowerCase();
}

// Shift+"[" types "{" (US, JIS, ABNT2); AltGr and unshifted (Programmer Dvorak) braces stay braces.
export function shiftedBracketKey(event: Pick<ShortcutEventLike, "key" | "shiftKey" | "altKey">) {
  if (!event.shiftKey || event.altKey) return undefined;
  return event.key === "{" ? "[" : event.key === "}" ? "]" : undefined;
}

// French AZERTY types "." on Shift+Comma. Dvorak puts comma and period on
// letter keys, where falling back to Ctrl+Shift+E would open the effort picker.
export function ctrlShiftPunctuationKey(event: ShortcutEventLike) {
  if (!event.ctrlKey || !event.shiftKey || event.altKey || event.metaKey) return undefined;
  if (event.code === "Comma" && event.key === ".") return ",";
  if (!event.code?.startsWith("Key")) return undefined;
  return event.key === "<" ? "," : event.key === ">" ? "." : undefined;
}

// The menu's Settings accelerator ("CmdOrCtrl+,") matches the typed character, and Dvorak types ","
// on KeyW, so that chord must not also be mod+w. Returns the physical letter to drop, unless it is
// the only way to reach the letter: XKB's Russian (phonetic, Dvorak) has "," on KeyW and no "w".
// macOS layouts without Latin letters type Latin under Cmd; elsewhere only the layout map can tell.
export function settingsAcceleratorLetterKey(
  event: Pick<ShortcutEventLike, "key" | "code" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">,
  isMac: boolean,
  keyboardLayoutMap?: ShortcutKeyboardLayoutMap,
): string | undefined {
  if (event.key !== "," || event.shiftKey || event.altKey) return undefined;
  if (isMac ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey) return undefined;
  const letter = event.code?.match(/^Key([A-Z])$/)?.[1]?.toLowerCase();
  if (!letter || isMac) return letter;
  return SHORTCUT_LAYOUT_CODES.some(
    (code) => keyboardLayoutMap?.get(code)?.toLowerCase() === letter,
  )
    ? letter
    : undefined;
}

export const SHORTCUT_LAYOUT_CODES: readonly string[] = [
  ...Object.keys(EVENT_CODE_SHORTCUT_KEYS),
  ...Array.from({ length: 26 }, (_, index) => `Key${String.fromCharCode(65 + index)}`),
];

export function resolveEventKeys(
  event: ShortcutEventLike,
  keyboardLayoutMap?: ShortcutKeyboardLayoutMap,
  allowDottedIFallback = false,
): Set<string> {
  const punctuation = ctrlShiftPunctuationKey(event);
  if (punctuation) {
    // Keep saved Dvorak "<" and ">" bindings. On AZERTY, "." would match the opposite direction.
    return new Set(event.key === "." ? [punctuation] : [punctuation, event.key]);
  }
  const layoutKey = normalizeEventKey(event.key);
  const keys = new Set([layoutKey]);
  if (allowDottedIFallback && layoutKey === "i\u0307") keys.add("i");
  const bracketKey = shiftedBracketKey(event);
  if (bracketKey) keys.add(bracketKey);
  // Named keys (a Neo/Bone navigation layer's arrows on letter keys) keep their own name.
  const typesCharacter = event.key.length === 1 || event.key === "Dead";
  const letterCode = typesCharacter ? event.code?.match(/^Key([A-Z])$/)?.[1] : undefined;
  const shortcutKey = shortcutKeyFromEvent(event, keyboardLayoutMap);
  if (letterCode && !/^[a-z]$/.test(shortcutKey)) {
    keys.add(letterCode.toLowerCase());
  }
  keys.add(shortcutKey);
  // Layout letters supplement, rather than replace, physical punctuation shortcuts.
  keys.add(shortcutKeyFromEvent(event));
  return keys;
}

export function matchesKeybindingShortcutModifiers(
  event: ShortcutModifierStateLike,
  shortcut: KeybindingShortcut,
  platform: string,
): boolean {
  const useMetaForMod = isMacPlatform(platform);
  const expectedMeta = shortcut.metaKey || (shortcut.modKey && useMetaForMod);
  const expectedCtrl = shortcut.ctrlKey || (shortcut.modKey && !useMetaForMod);
  return (
    event.metaKey === expectedMeta &&
    event.ctrlKey === expectedCtrl &&
    event.shiftKey === shortcut.shiftKey &&
    event.altKey === shortcut.altKey
  );
}

export interface KeybindingShortcutMatcher {
  /** Every shortcut key this event can match; a shortcut with another key never matches. */
  readonly keys: ReadonlySet<string>;
  readonly matches: (shortcut: KeybindingShortcut) => boolean;
}

/** Reads everything a shortcut match needs from the event once, for testing many shortcuts. */
export function createKeybindingShortcutMatcher(
  event: ShortcutEventLike,
  platform: string,
  keyboardLayoutMap?: ShortcutKeyboardLayoutMap,
  allowDottedIFallback = true,
): KeybindingShortcutMatcher {
  const isMac = isMacPlatform(platform);
  const letterKey = duplicateSymbolLetterKey(event, keyboardLayoutMap);
  const keys =
    !isMac &&
    event.getModifierState?.("AltGraph") &&
    ((!event.ctrlKey && !event.altKey) || !/^[a-z0-9]$/i.test(event.key))
      ? new Set<string>()
      : letterKey
        ? new Set([letterKey])
        : resolveEventKeys(
            event,
            isMac && event.altKey ? keyboardLayoutMap : undefined,
            allowDottedIFallback,
          );
  // A duplicated symbol's letter key already resolved as its letter above and keeps it.
  const settingsLetterKey = letterKey
    ? undefined
    : settingsAcceleratorLetterKey(event, isMac, keyboardLayoutMap);
  if (settingsLetterKey) keys.delete(settingsLetterKey);
  return {
    keys,
    matches: (shortcut) =>
      keys.has(shortcut.key) &&
      event.metaKey === (shortcut.metaKey || (shortcut.modKey && isMac)) &&
      event.ctrlKey === (shortcut.ctrlKey || (shortcut.modKey && !isMac)) &&
      event.shiftKey === shortcut.shiftKey &&
      event.altKey === shortcut.altKey,
  };
}

export function matchesKeybindingShortcut(
  event: ShortcutEventLike,
  shortcut: KeybindingShortcut,
  platform: string,
  keyboardLayoutMap?: ShortcutKeyboardLayoutMap,
  allowDottedIFallback = true,
): boolean {
  return createKeybindingShortcutMatcher(
    event,
    platform,
    keyboardLayoutMap,
    allowDottedIFallback,
  ).matches(shortcut);
}
