import { type IKeyboardState, useKeyboardState } from "react-native-keyboard-controller";

import { isPromptOpen } from "../../components/ui/openPrompt";

let pageHeight = 0;

function selectPageHeight(keyboard: IKeyboardState) {
  if (keyboard.height === 0 || !isPromptOpen()) pageHeight = keyboard.height;
  return pageHeight;
}

/**
 * The keyboard height a page has to clear. An alert's own keyboard, such as Rename's, leaves it as
 * it was. `useKeyboardState` selects only on keyboard events, so closing the alert does not count
 * its keyboard while that slides away.
 */
export function usePageKeyboardHeight(): number {
  return useKeyboardState(selectPageHeight);
}
