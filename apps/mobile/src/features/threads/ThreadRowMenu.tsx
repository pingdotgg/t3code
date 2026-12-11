import { Menu } from "../../components/ui/Menu";
import type { ThreadRowMenuProps } from "./ThreadRowMenu.types";

export function ThreadRowMenu({
  identity: _identity,
  sheetTitle: _title,
  sheetSubtitle: _subtitle,
  ...props
}: ThreadRowMenuProps) {
  return <Menu {...props} shouldOpenOnLongPress />;
}
