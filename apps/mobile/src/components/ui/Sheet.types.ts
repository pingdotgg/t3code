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
  /** Set to false to close it from code; unmounting it instead skips the wait for `onClose`. */
  readonly open?: boolean;
  /** Runs once the sheet is on screen. */
  readonly onShown?: (() => void) | undefined;
  /** Blocks the close button and the swipe, such as while a submit is in flight. */
  readonly dismissDisabled?: boolean;
  /** Holds input that closing loses, so a tap outside, a swipe or Back asks first. */
  readonly unsaved?: boolean;
  /** The trailing action of a form, such as Save. The close button then leads and cancels. */
  readonly confirm?: AppBarConfirm;
  /** Opens at full height, for a long form. */
  readonly fullHeight?: boolean;
  readonly page?: SheetPage | undefined;
}
