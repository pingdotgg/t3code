import { useSyncExternalStore } from "react";
import { KeyboardController, KeyboardEvents } from "react-native-keyboard-controller";

// `useKeyboardState` only flips on willShow and didHide. This follows the will-events, so a
// layout that makes room for the keyboard gives it back as soon as the keyboard starts hiding.
// Android repairs a keyboard that changed without animating (closed under an overlay or a
// recreated activity) with did-events alone, so those set the state too.
let keyboardShowing = KeyboardController.isVisible();
function subscribeKeyboardShowing(onChange: () => void) {
  keyboardShowing = KeyboardController.isVisible();
  const set = (showing: boolean) => () => {
    if (keyboardShowing === showing) return;
    keyboardShowing = showing;
    onChange();
  };
  const subscriptions = [
    KeyboardEvents.addListener("keyboardWillShow", set(true)),
    KeyboardEvents.addListener("keyboardDidShow", set(true)),
    KeyboardEvents.addListener("keyboardWillHide", set(false)),
    KeyboardEvents.addListener("keyboardDidHide", set(false)),
  ];
  return () => {
    for (const subscription of subscriptions) subscription.remove();
  };
}
const getKeyboardShowing = () => keyboardShowing;

export function useSoftKeyboardShowing() {
  return useSyncExternalStore(subscribeKeyboardShowing, getKeyboardShowing);
}
