// Pure SnapShot constants and helpers kept free of Schema definitions so desktop worker bundles
// do not pull settings or chatAttachment schemas into helper processes.
export const SNAP_SHOT_MODIFIERS = ["shift", "meta", "control", "alt"] as const;
type SnapShotModifierValue = (typeof SNAP_SHOT_MODIFIERS)[number];

export const SNAP_SHOT_ACCESSIBLE_TEXT_MAX_CHARS = 32_000;
export const SNAP_SHOT_ACCESSIBILITY_MAX_NODES = 10_000;
export const SNAP_SHOT_ACCESSIBILITY_MAX_SERIALIZED_CHARS = 32_000;

type SnapShotModifierPairShortcutValue =
  | { readonly kind: "both-shift-keys" }
  | { readonly kind: "modifier-pair"; readonly modifier: SnapShotModifierValue };

export function isModifierPairShortcut<T extends object>(
  shortcut: T | SnapShotModifierPairShortcutValue,
): shortcut is SnapShotModifierPairShortcutValue {
  return "kind" in shortcut;
}

export function snapShotShortcutModifierPair(
  shortcut: SnapShotModifierPairShortcutValue,
): SnapShotModifierValue {
  return shortcut.kind === "both-shift-keys" ? "shift" : shortcut.modifier;
}

const APPLE_MODIFIER_LABELS: Record<SnapShotModifierValue, string> = {
  shift: "Shift",
  meta: "Command",
  control: "Control",
  alt: "Option",
};
const OTHER_MODIFIER_LABELS: Record<SnapShotModifierValue, string> = {
  shift: "Shift",
  meta: "Super",
  control: "Ctrl",
  alt: "Alt",
};

export function snapShotModifierPairLabel(modifier: SnapShotModifierValue, apple: boolean): string {
  const label = (apple ? APPLE_MODIFIER_LABELS : OTHER_MODIFIER_LABELS)[modifier];
  return `${label} + ${label}`;
}
