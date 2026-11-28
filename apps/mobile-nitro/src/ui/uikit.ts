import { T3UIKit } from "app-t3uikit";

type Listener = (height: number, duration: number) => void;

let native: T3UIKit | undefined;
const listeners = new Set<Listener>();
let lastHeight = 0;

/** Keyboard overlap of the screen bottom in points; the native module allows one listener, so fan out here. */
export function subscribeKeyboard(listener: Listener): () => void {
  native ??= new T3UIKit();
  if (listeners.size === 0) {
    native.setOnFrameChange((height, duration) => {
      lastHeight = height;
      for (const current of listeners) current(height, duration);
    });
  }
  listeners.add(listener);
  listener(lastHeight, 0);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) native?.setOnFrameChange(undefined);
  };
}

export function dismissKeyboard(): void {
  native ??= new T3UIKit();
  native.dismiss();
}

/** See T3UIKit.hideFlippedScrollEdgeEffects; call once a flipped list is on screen. */
export function hideFlippedScrollEdgeEffects(): void {
  native ??= new T3UIKit();
  native.hideFlippedScrollEdgeEffects();
}
