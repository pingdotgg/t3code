import { AndroidFormSheet } from "./AndroidFormSheet.android";
import type { PaneSheetProps } from "./PaneSheet.types";
export type { PaneSheetProps } from "./PaneSheet.types";

/** A native sheet holding a pane that draws its own bar, which runs up under the drawn grabber. */
export function PaneSheet(props: PaneSheetProps) {
  return <AndroidFormSheet {...props} pane />;
}
