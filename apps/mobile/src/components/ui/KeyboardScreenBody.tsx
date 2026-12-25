import type { ReactNode } from "react";

/** A screen's body below its bar. On iOS each scroll view insets itself for the keyboard. */
export function KeyboardScreenBody({ children }: { readonly children: ReactNode }) {
  return children;
}
