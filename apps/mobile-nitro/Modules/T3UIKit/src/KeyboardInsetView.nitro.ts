import { Android, iOS } from "nitro-core";
import type { View } from "react-nitro-renderer/hybrids";

export * from "#nitro/KeyboardInsetView";

/**
 * Keeps a screen clear of the keyboard in UIKit's layout pass on `keyboardLayoutGuide`, so it moves
 * with the keyboard's curve and interactive dismissal: the last child rides the keyboard, and the first
 * scroll view inside gains the overlap plus that child's height as inset. Lay out for no keyboard.
 */
@iOS({ language: "swift", implementation: { className: "HybridKeyboardInsetView" } })
@Android({ language: "kotlin", implementation: { className: "HybridKeyboardInsetView" } })
export declare class KeyboardInsetView extends View {
  public constructor();
}
