import type { DeviceKeyboardKeys } from "@t3tools/contracts/device";

const ISO_KEYBOARD_TYPE = 41;
const ISO_KEY = 0x64;
/** The keys of a `DeviceKeyboardKeys` level. */
const USAGES = [
  ...Array.from({ length: 36 }, (_, index) => 0x04 + index),
  0x2d,
  0x2e,
  0x2f,
  0x30,
  0x31,
  0x33,
  0x34,
  0x35,
  0x36,
  0x37,
  0x38,
  ISO_KEY,
];
const SPACE = { usage: 0x2c, modifiers: 0 };
/** No modifier, Shift, Option, and both, as UCKeyboardLayout numbers them. */
const LEVEL_MODIFIERS = [0, 2, 8, 10];

/**
 * Reads a `UCKeyboardLayout`, which Apple documents in UnicodeUtilities.h. Unlike on macOS, the
 * files in iOS index keys by HID usage.
 */
const readUchr = (bytes: Buffer) => {
  const u16 = (at: number) => bytes.readUInt16LE(at);
  const u32 = (at: number) => bytes.readUInt32LE(at);

  const typeEntries = Array.from({ length: Math.min(u32(8), 64) }, (_, index) => 12 + index * 28);
  const type =
    typeEntries.find((at) => u32(at) <= ISO_KEYBOARD_TYPE && u32(at + 4) >= ISO_KEYBOARD_TYPE) ??
    12;
  const modifierTable = u32(type + 8);
  const characterTables = u32(type + 12);
  const stateRecords = u32(type + 16);
  const sequences = u32(type + 24);

  const textOf = (output: number) => {
    if (output >= 0xfffe) return "";
    const index = output & 0x3fff;
    if (sequences && (output & 0xc000) === 0x8000 && index < u16(sequences + 2)) {
      const at = sequences + 4 + index * 2;
      return bytes.toString("utf16le", sequences + u16(at), sequences + u16(at + 2));
    }
    return String.fromCharCode(output);
  };

  /** What a key types after a dead key's `state`, and the state it leaves. */
  return (usage: number, modifiers: number, state = 0) => {
    const table =
      modifiers < u32(modifierTable + 4)
        ? bytes.readUInt8(modifierTable + 8 + modifiers)
        : u16(modifierTable + 2);
    if (table >= u32(characterTables + 4) || usage >= u16(characterTables + 2)) return null;
    const output = u16(u32(characterTables + 8 + table * 4) + usage * 2);
    const index = output & 0x3fff;
    if (!stateRecords || (output & 0xc000) !== 0x4000 || index >= u16(stateRecords + 2))
      return state === 0 ? { text: textOf(output), next: 0 } : null;

    const record = u32(stateRecords + 4 + index * 4);
    if (state === 0) return { text: textOf(u16(record)), next: u16(record + 2) };
    const count = u16(record + 4);
    const isRange = u16(record + 6) === 2;
    for (let entry = 0; entry < count; entry++) {
      const at = record + 8 + entry * (isRange ? 8 : 4);
      const offset = state - u16(at);
      if (!isRange && offset === 0) return { text: textOf(u16(at + 2)), next: 0 };
      if (!isRange || offset < 0 || offset > bytes.readUInt8(at + 2)) continue;
      const delta = offset * bytes.readUInt8(at + 3);
      const character = u16(at + 4);
      const next = u16(at + 6);
      return {
        text: textOf(character < 0xfffe ? character + delta : character),
        next: next ? next + delta : 0,
      };
    }
    return null;
  };
};

const isCharacter = (text: string) => [...text].length === 1 && !/[\p{Cc}\p{Cs}]/u.test(text);

/** The keys of one of iOS's hardware layout files. Throws when the file is not one. */
export const decodeIosKeyboardLayout = (bytes: Buffer): DeviceKeyboardKeys => {
  const press = readUchr(bytes);
  const keys = LEVEL_MODIFIERS.flatMap((modifiers) =>
    USAGES.map((usage) => {
      const { text, next } = press(usage, modifiers) ?? { text: "", next: 0 };
      return {
        usage,
        modifiers,
        character: isCharacter(text) ? text : " ",
        deadState: text === "" ? next : 0,
      };
    }),
  );
  const bases = new Map([[" ", SPACE]]);
  const isoKeysLast = keys.toSorted((a, b) => +(a.usage === ISO_KEY) - +(b.usage === ISO_KEY));
  for (const key of isoKeysLast) if (!bases.has(key.character)) bases.set(key.character, key);

  const deadKeys = keys.flatMap(({ deadState }, index) => {
    if (deadState === 0) return [];
    const pairs = [...bases].map(([base, key]) => {
      const result = press(key.usage, key.modifiers, deadState);
      return result?.next === 0 && isCharacter(result.text) ? base + result.text : "";
    });
    return [[String(index), pairs.join("")] as const];
  });
  return {
    levels: LEVEL_MODIFIERS.map((level) =>
      keys
        .filter((key) => key.modifiers === level)
        .map((key) => key.character)
        .join(""),
    ),
    deadKeys: Object.fromEntries(deadKeys),
  };
};

/** iOS's "US" layout, for hosts that cannot run commands. */
export const US_KEYBOARD_KEYS: DeviceKeyboardKeys = {
  levels: [
    "abcdefghijklmnopqrstuvwxyz1234567890-=[]\\;'`,./§",
    'ABCDEFGHIJKLMNOPQRSTUVWXYZ!@#$%^&*()_+{}|:"~<>?±',
    "å∫ç∂ ƒ©˙ ∆˚¬µ øπœ®ß† √∑≈¥Ω¡™£¢∞§¶•ªº–≠“‘«…æ ≤≥÷§",
    // oxlint-disable-next-line t3code/no-em-dash-copy -- A character table, not copy.
    "ÅıÇÎ´Ï˝ÓˆÔ\uf8ffÒÂ˜Ø∏Œ‰Íˇ¨◊„˛Á¸⁄€‹›ﬁﬂ‡°·‚—±”’»ÚÆ`¯˘¿±",
  ],
  deadKeys: {
    100: " ´aáAÁeéEÉiíIÍoóOÓuúUÚ",
    104: " ˆaâAÂeêEÊiîIÎoôOÔuûUÛ",
    109: " ˜aãAÃnñNÑoõOÕ",
    116: " ¨aäAÄeëEËiïIÏoöOÖuüUÜyÿYŸ",
    139: " `aàAÀeèEÈiìIÌoòOÒuùUÙ",
  },
};
