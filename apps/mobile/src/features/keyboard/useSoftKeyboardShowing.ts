import { useSyncExternalStore } from "react";
import { KeyboardController, KeyboardEvents } from "react-native-keyboard-controller";

// Follows the will-events so a layout gives the keyboard's room back as soon as it starts hiding.
// Android can skip them: a cancelled show ends with didHide alone, and a nonanimated IME change
// resyncs with a lone did-event, so the did-events settle the state.
const subscribers = new Set<() => void>();
let keyboardShowing = KeyboardController.isVisible();

const update = (showing: boolean) => () => {
  keyboardShowing = showing;
  for (const subscriber of subscribers) subscriber();
};
KeyboardEvents.addListener("keyboardWillShow", update(true));
KeyboardEvents.addListener("keyboardDidShow", update(true));
KeyboardEvents.addListener("keyboardWillHide", update(false));
KeyboardEvents.addListener("keyboardDidHide", update(false));

function subscribeKeyboardShowing(onChange: () => void) {
  subscribers.add(onChange);
  return () => {
    subscribers.delete(onChange);
  };
}
const getKeyboardShowing = () => keyboardShowing;

export function useSoftKeyboardShowing() {
  return useSyncExternalStore(subscribeKeyboardShowing, getKeyboardShowing);
}
