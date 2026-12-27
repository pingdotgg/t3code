import type { DeviceKeyboardKeys } from "@t3tools/contracts/device";

// From the macOS layouts in Unicode CLDR 43 (keyboards/osx), the last release with one file per
// macOS layout. The license is in LICENSE.cldr.
import KEYBOARD_LAYOUTS from "./keyboardLayouts.json" with { type: "json" };

const LAYOUTS = new Map<string, DeviceKeyboardKeys>(Object.entries(KEYBOARD_LAYOUTS));

/** The keys of the layout iOS calls `name`, or null when it is not a known one. */
export const keyboardKeysFor = (name: string): DeviceKeyboardKeys | null =>
  // iOS and CLDR punctuate names differently: "US" is "U.S.". "ABC" types the same as "US".
  LAYOUTS.get(name === "ABC" ? "us" : name.toLowerCase().replace(/[^a-z0-9]/g, "")) ?? null;
