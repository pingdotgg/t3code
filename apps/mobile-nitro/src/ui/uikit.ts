import { T3UIKit } from "app-t3uikit";

let native: T3UIKit | undefined;

export function dismissKeyboard(): void {
  native ??= new T3UIKit();
  native.dismiss();
}

/** See T3UIKit.hideFlippedScrollEdgeEffects; call once a flipped list is on screen. */
export function hideFlippedScrollEdgeEffects(): void {
  native ??= new T3UIKit();
  native.hideFlippedScrollEdgeEffects();
}

/** A native action sheet; resolves the chosen index, or -1. */
export function chooseOption(
  title: string,
  options: ReadonlyArray<{ readonly title: string; readonly selected: boolean }>,
): Promise<number> {
  native ??= new T3UIKit();
  return native.chooseOption(title, [...options]);
}

/** See T3UIKit.installComposeTab: the compose button that floats beside the tab bar. */
export function installComposeTab(title: string, systemImage: string, onPress: () => void): void {
  native ??= new T3UIKit();
  native.installComposeTab(title, systemImage, onPress);
}

/** See T3UIKit.setComposeTabHidden: hides the floating tab bar while a tab has a screen pushed. */
export function setComposeTabHidden(hidden: boolean): void {
  native ??= new T3UIKit();
  native.setComposeTabHidden(hidden);
}
