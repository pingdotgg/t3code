import type { ReactNode } from "react";

export interface EnterKeyBoundaryProps {
  /** Runs for a hardware keyboard's plain Enter on the focused child, instead of its press. */
  readonly onEnter: (() => void) | undefined;
  readonly children: ReactNode;
}

/** Only Android presses a focused control on Enter; iOS uses Space. */
export function EnterKeyBoundary(props: EnterKeyBoundaryProps) {
  return props.children;
}
