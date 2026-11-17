import type { ReactNode } from "react";

export interface SheetProps {
  readonly title: string;
  readonly children: ReactNode;
  readonly onClose: () => void;
  /** Replaces the close icon with a text button, such as "Done" when closing saves. */
  readonly closeLabel?: string;
  /** Android only: sizes the sheet to its content instead of half the screen. */
  readonly fitToContents?: boolean;
  /** Blocks the close button and the swipe, such as while a submit is in flight. */
  readonly dismissDisabled?: boolean;
}
