import type { AppBarAction, AppBarMenu, AppBarMenuItem } from "./AppBar.types";

/** Folds a bar's trailing buttons and menus, then its title actions under a divider, into one ellipsis menu. */
export function appBarMoreMenu(
  title: string,
  actions: ReadonlyArray<AppBarAction>,
  menus: ReadonlyArray<AppBarMenu>,
  titleItems: ReadonlyArray<AppBarMenuItem> = [],
): AppBarMenu {
  return {
    title,
    untitled: true,
    icon: "ellipsis",
    items: [
      ...actions.map((action) => ({
        id: action.accessibilityLabel,
        title: action.menuTitle ?? action.accessibilityLabel,
        icon: typeof action.icon === "string" ? action.icon : action.icon.ios,
        subtitle: action.subtitle,
        disabled: action.disabled || action.loading,
        selected: action.selected,
        destructive: action.destructive,
        onPress: action.onPress,
      })),
      ...menus.map((menu) => ({
        id: menu.title,
        title: menu.menuTitle ?? menu.title,
        icon: typeof menu.icon === "string" ? menu.icon : menu.icon.ios,
        items: menu.items,
      })),
      ...(titleItems.length ? [{ id: "title-actions", inline: true, items: titleItems }] : []),
    ],
  };
}
