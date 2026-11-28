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
