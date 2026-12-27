import type { DeviceKeyboardKeys } from "@t3tools/contracts/device";

export interface LayoutKey {
  readonly usage: number;
  readonly shift: boolean;
  readonly option: boolean;
}

const SPACE: LayoutKey = { usage: 0x2c, shift: false, option: false };
const ISO_KEY_USAGE = 0x64;
/** The HID usages behind the characters of each `DeviceKeyboardKeys` level. */
const LEVEL_USAGES = [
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
  ISO_KEY_USAGE,
];

const keyAt = (index: number): LayoutKey => {
  const level = Math.floor(index / LEVEL_USAGES.length);
  return {
    usage: LEVEL_USAGES[index % LEVEL_USAGES.length] ?? 0,
    shift: level % 2 === 1,
    option: level >= 2,
  };
};

export type KeyboardLayout = ReturnType<typeof createKeyboardLayout>;

export function createKeyboardLayout({ levels, deadKeys }: DeviceKeyboardKeys) {
  const keys = new Map<string, LayoutKey>([[" ", SPACE]]);
  const isoKeys: Array<readonly [string, LayoutKey]> = [];
  for (const [index, character] of levels.flatMap((level) => [...level]).entries()) {
    const key = keyAt(index);
    if (key.usage === ISO_KEY_USAGE) isoKeys.push([character, key]);
    else if (!keys.has(character)) keys.set(character, key);
  }
  // Not every keyboard has the ISO key, so it only types what no other key does.
  for (const [character, key] of isoKeys) if (!keys.has(character)) keys.set(character, key);

  const accented = new Map<string, ReadonlyArray<LayoutKey>>();
  const deadPositions = new Set<string>();
  for (const [index, pairs] of Object.entries(deadKeys)) {
    const dead = keyAt(Number(index));
    deadPositions.add(`${dead.usage} ${dead.shift} ${dead.option}`);
    const characters = [...pairs];
    for (let at = 0; at + 1 < characters.length; at += 2) {
      const letter = keys.get(characters[at] ?? "");
      const result = characters[at + 1] ?? "";
      if (letter && !accented.has(result)) accented.set(result, [dead, letter]);
    }
  }

  return {
    /** The keys that type `character` in turn. Empty when the layout cannot type it. */
    keysFor: (character: string): ReadonlyArray<LayoutKey> => {
      const key = keys.get(character);
      return key ? [key] : (accented.get(character) ?? []);
    },
    isDeadKey: (key: LayoutKey) => deadPositions.has(`${key.usage} ${key.shift} ${key.option}`),
  };
}

export const US_KEYBOARD_LAYOUT = createKeyboardLayout({
  levels: [
    "abcdefghijklmnopqrstuvwxyz1234567890-=[]\\;'`,./§",
    'ABCDEFGHIJKLMNOPQRSTUVWXYZ!@#$%^&*()_+{}|:"~<>?±',
    "å∫ç∂ ƒ©˙ ∆˚¬µ øπœ®ß† √∑≈¥Ω¡™£¢∞§¶•ªº–≠“‘«…æ ≤≥÷§",
    // oxlint-disable-next-line t3code/no-em-dash-copy -- A character table, not copy.
    "ÅıÇÎ´Ï˝ÓˆÔ ÒÂ˜Ø∏Œ‰Íˇ¨◊„˛Á¸⁄€‹›ﬁﬂ‡°·‚—±”’»ÚÆ`¯˘¿±",
  ],
  deadKeys: {
    100: " ´aáAÁeéEÉiíIÍoóOÓuúUÚ",
    104: " ˆaâAÂeêEÊiîIÎoôOÔuûUÛ",
    109: " ˜aãAÃnñNÑoõOÕ",
    116: " ¨aäAÄeëEËiïIÏoöOÖuüUÜyÿYŸ",
    139: " `aàAÀeèEÈiìIÌoòOÒuùUÙ",
  },
});
