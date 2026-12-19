import type { ReactNode } from "react";

export interface SheetProps {
  readonly title: string;
  readonly children: ReactNode;
  readonly onClose: () => void;
  /** Replaces the close icon with a text button, such as "Done" when closing saves. */
  readonly closeLabel?: string;
  /** Sizes the sheet to its content instead of half the screen. */
  readonly fitToContents?: boolean;
  /** Set false to close the sheet; `onClose` runs once it has finished closing. */
  readonly open?: boolean;
  /** Called once the open transition ends, when an input can take focus. */
  readonly onDidAppear?: () => void;
  /** Blocks the close button and the swipe, such as while a submit is in flight. */
  readonly dismissDisabled?: boolean;
}
