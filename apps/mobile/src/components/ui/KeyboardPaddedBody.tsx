import type { ReactNode } from "react";

/** iOS scroll views inset for the keyboard themselves (`automaticallyAdjustKeyboardInsets`). */
export function KeyboardPaddedBody(props: { readonly children: ReactNode }) {
  return props.children;
}
