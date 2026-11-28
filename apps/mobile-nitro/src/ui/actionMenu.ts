import { chooseOption } from "./uikit.ts";

export interface ActionMenuItem {
  readonly title: string;
  readonly selected?: boolean;
  readonly onPress: () => void;
}

/**
 * apps/mobile's header "…" menus. The native bar's buttons take no menu yet, so the button opens
 * the items as an action sheet.
 */
export function openActionMenu(title: string, items: ReadonlyArray<ActionMenuItem>): void {
  void chooseOption(
    title,
    items.map((item) => ({ title: item.title, selected: item.selected === true })),
  ).then((index) => items[index]?.onPress());
}
