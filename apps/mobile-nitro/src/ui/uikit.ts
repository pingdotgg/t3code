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
