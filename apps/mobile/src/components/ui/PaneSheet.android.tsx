import { AndroidFormSheet } from "./AndroidFormSheet.android";
import type { PaneSheetProps } from "./PaneSheet.types";
export type { PaneSheetProps } from "./PaneSheet.types";

export function PaneSheet(props: PaneSheetProps) {
  return <AndroidFormSheet {...props} pane />;
}
