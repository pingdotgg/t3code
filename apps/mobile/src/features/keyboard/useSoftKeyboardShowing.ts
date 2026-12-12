import { useSyncExternalStore } from "react";
import { KeyboardController, KeyboardEvents } from "react-native-keyboard-controller";

// `useKeyboardState` keeps the keyboard visible until keyboardDidHide. This follows the will-events,
// so a layout that makes room for the keyboard gives it back as soon as the keyboard starts hiding,
// plus the did-events, so a show cancelled before it animates (app relaunched while the launcher's
// keyboard is up) is corrected by the repair events the patched keyboard-controller emits.
let keyboardShowing = KeyboardController.isVisible();
function subscribeKeyboardShowing(onChange: () => void) {
  keyboardShowing = KeyboardController.isVisible();
  const show = () => {
    keyboardShowing = true;
    onChange();
  };
  const hide = () => {
    keyboardShowing = false;
    onChange();
  };
  const willShow = KeyboardEvents.addListener("keyboardWillShow", show);
  const didShow = KeyboardEvents.addListener("keyboardDidShow", show);
  const willHide = KeyboardEvents.addListener("keyboardWillHide", hide);
  const didHide = KeyboardEvents.addListener("keyboardDidHide", hide);
  return () => {
    willShow.remove();
    didShow.remove();
    willHide.remove();
    didHide.remove();
  };
}
const getKeyboardShowing = () => keyboardShowing;

export function useSoftKeyboardShowing() {
  return useSyncExternalStore(subscribeKeyboardShowing, getKeyboardShowing);
}
