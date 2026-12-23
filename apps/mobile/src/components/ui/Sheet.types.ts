import type { ReactNode } from "react";

import type { AppBarConfirm } from "./AppBar.types";

/** A page pushed over a sheet's content, with its own title and a back button. */
export interface SheetPage {
  readonly title: string;
  readonly children: ReactNode;
  readonly onBack: () => void;
}

export interface SheetProps {
  readonly title: string;
  readonly children: ReactNode;
  /** Runs once the sheet has finished leaving. iOS drops a sheet presented any sooner. */
  readonly onClose: () => void;
  /** Replaces the close icon with a text button, such as "Done" when closing saves. */
  readonly closeLabel?: string;
  /** Sizes the sheet to its content instead of half the screen. */
  readonly fitToContents?: boolean;
  /** Set to false to close it from code; unmounting it instead skips the wait for `onClose`. */
  readonly open?: boolean;
  /** Runs once the sheet is on screen. */
  readonly onShown?: (() => void) | undefined;
  /** Blocks the close button and the swipe, such as while a submit is in flight. */
  readonly dismissDisabled?: boolean;
  /** The trailing action of a form, such as Save. The close button then leads and cancels. */
  readonly confirm?: AppBarConfirm;
  /** Opens at full height, for a long form. */
  readonly fullHeight?: boolean;
  readonly page?: SheetPage | undefined;
}
