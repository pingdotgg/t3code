import {
  isModifierPairShortcut,
  type SnapShotModifier,
  type SnapShotShortcut,
  snapShotModifierPairLabel,
  snapShotShortcutModifierPair,
} from "@t3tools/contracts/settings";
import { type KeybindingShortcut } from "@t3tools/contracts/keybindings";
import { isMacPlatform, parseKeybindingShortcut } from "@t3tools/shared/keybindings";

import {
  formatShortcutLabel,
  keybindingFromKeyPress,
  shortcutConflictKey,
} from "../../settings/CoreKeybindingsLogic.ts";

// Ports of apps/web's lib/snapShotShortcut.ts and useSnapShotShortcutRecorder's key handling.

export function formatSnapShotShortcutLabel(shortcut: SnapShotShortcut, platform: string): string {
  return isModifierPairShortcut(shortcut)
    ? snapShotModifierPairLabel(snapShotShortcutModifierPair(shortcut), isMacPlatform(platform))
    : formatShortcutLabel(shortcut, platform);
}

export function sameSnapShotShortcut(
  left: SnapShotShortcut,
  right: SnapShotShortcut,
  platform: string,
): boolean {
  if (isModifierPairShortcut(left) || isModifierPairShortcut(right)) {
    return (
      isModifierPairShortcut(left) &&
      isModifierPairShortcut(right) &&
      snapShotShortcutModifierPair(left) === snapShotShortcutModifierPair(right)
    );
  }
  return shortcutConflictKey(left, platform) === shortcutConflictKey(right, platform);
}

/** The T3 Code command that already uses `shortcut`, or null. */
export function snapShotKeybindingConflict(
  shortcut: SnapShotShortcut,
  keybindings: ReadonlyArray<{ readonly command: string; readonly shortcut: KeybindingShortcut }>,
  platform: string,
): string | null {
  if (isModifierPairShortcut(shortcut)) return null;
  const key = shortcutConflictKey(shortcut, platform);
  return (
    keybindings.find((binding) => shortcutConflictKey(binding.shortcut, platform) === key)
      ?.command ?? null
  );
}

const MODIFIER_FROM_KEY: Readonly<Record<string, SnapShotModifier>> = {
  Shift: "shift",
  Meta: "meta",
  OS: "meta",
  Control: "control",
  Alt: "alt",
  AltGraph: "alt",
};
const MODIFIER_CODES: Readonly<Record<SnapShotModifier, readonly [string, string]>> = {
  shift: ["ShiftLeft", "ShiftRight"],
  meta: ["MetaLeft", "MetaRight"],
  control: ["ControlLeft", "ControlRight"],
  alt: ["AltLeft", "AltRight"],
};

export interface RecorderKey {
  readonly key: string;
  readonly code: string;
  readonly meta: boolean;
  readonly ctrl: boolean;
  readonly alt: boolean;
  readonly shift: boolean;
}

/** What one key press means while a shortcut records. */
export type RecorderStep =
  | { readonly _tag: "Ignore" }
  | { readonly _tag: "Cancel" }
  | { readonly _tag: "Hold"; readonly held: ReadonlyArray<string> }
  | { readonly _tag: "NeedsKey" }
  | { readonly _tag: "NeedsModifier" }
  | { readonly _tag: "Record"; readonly shortcut: SnapShotShortcut };

export function recorderStep(
  press: RecorderKey,
  held: ReadonlyArray<string>,
  allowModifierPairs: boolean,
  platform: string,
): RecorderStep {
  if (press.key === "Escape") return { _tag: "Cancel" };
  const modifier = MODIFIER_FROM_KEY[press.key];
  if (modifier) {
    const next = held.includes(press.code) ? held : [...held, press.code];
    const [left, right] = MODIFIER_CODES[modifier];
    if (!next.includes(left) || !next.includes(right)) return { _tag: "Hold", held: next };
    if (!allowModifierPairs) return { _tag: "NeedsKey" };
    return {
      _tag: "Record",
      shortcut:
        modifier === "shift" ? { kind: "both-shift-keys" } : { kind: "modifier-pair", modifier },
    };
  }
  // A global shortcut without a modifier would take that key from every app.
  if (!press.meta && !press.ctrl && !press.alt && !press.shift) return { _tag: "NeedsModifier" };
  const input = keybindingFromKeyPress(press, platform);
  const shortcut = input === null ? null : parseKeybindingShortcut(input);
  return shortcut === null ? { _tag: "Ignore" } : { _tag: "Record", shortcut };
}
