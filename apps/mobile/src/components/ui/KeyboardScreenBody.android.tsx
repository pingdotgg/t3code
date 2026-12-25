import { use, type ReactNode } from "react";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";

import { RoutedFormSheetContext } from "./RoutedFormSheetContext";

/** A screen's body below its bar, kept above the keyboard: the edge-to-edge window never resizes. */
export function KeyboardScreenBody({ children }: { readonly children: ReactNode }) {
  // A routed form sheet already rises with the keyboard, and padding too would count it twice.
  if (use(RoutedFormSheetContext)) return children;
  return (
    <KeyboardAvoidingView automaticOffset behavior="padding" className="flex-1">
      {children}
    </KeyboardAvoidingView>
  );
}
