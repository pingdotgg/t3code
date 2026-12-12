import type { MenuProps } from "../../components/ui/Menu.types";

export type ThreadRowMenuProps = Pick<
  MenuProps,
  "actions" | "onPressAction" | "accessibilityLabel" | "children"
> & {
  /** The row's thread; Android closes its sheet when a recycled row rebinds. */
  readonly identity: string;
  /** Android's sheet header: which thread the actions apply to. */
  readonly sheetTitle: string;
  readonly sheetSubtitle?: string;
};
