import type { ReactNode } from "react";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";

/** Shrinks a list's body above the keyboard so its last rows can scroll into view. */
export function KeyboardPaddedBody(props: { readonly children: ReactNode }) {
  return (
    <KeyboardAvoidingView automaticOffset behavior="padding" className="flex-1">
      {props.children}
    </KeyboardAvoidingView>
  );
}
