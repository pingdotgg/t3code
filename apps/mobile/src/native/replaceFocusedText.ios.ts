import { requireNativeModule } from "expo";

const NativeControls = requireNativeModule<{
  replaceFocusedText(start: number, end: number, text: string): Promise<boolean>;
}>("T3NativeControls");

/**
 * Edits the focused input as typing would. Setting `value` on iOS clears the input's undo history.
 * False when no input has focus.
 */
export function replaceFocusedText(edit: {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}): Promise<boolean> | false {
  return NativeControls.replaceFocusedText(edit.start, edit.end, edit.text);
}
