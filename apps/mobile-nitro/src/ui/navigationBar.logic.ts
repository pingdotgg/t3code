import type { NavigationAction, NavigationFilter, NavigationMenuItem } from "app-t3uikit";

/** One row of the bar's menu; `onPress` runs when it is chosen. */
export type MenuItem = {
  readonly id: string;
  readonly title: string;
  readonly icon: string;
  readonly subtitle?: string;
  readonly destructive?: boolean;
  readonly disabled?: boolean;
  readonly selected?: boolean;
  readonly onPress: () => void;
};

/** A named icon button in the header that opens a native menu (matching apps/mobile's AppBarMenu). */
export type HeaderMenu = {
  readonly id: string;
  readonly title: string;
  readonly icon: string;
  readonly items: ReadonlyArray<MenuItem>;
  /** Android: render this menu as its own inline header button even without `androidMenuButtons`. */
  readonly androidInline?: boolean;
  /** Optional CSS tint color for semantic emphasis on the header menu button. */
  readonly tintColor?: string;
  /** Optional accessibility label overriding `title` on native controls. */
  readonly accessibilityLabel?: string;
  /** Keeps this menu pinned outside iPhone Duo's collapsed More actions menu when room allows. */
  readonly pinOutsideDuoMore?: boolean;
};

export function sameFilter(a: NavigationFilter, b: NavigationFilter): boolean {
  return (
    a.id === b.id &&
    a.title === b.title &&
    a.group === b.group &&
    a.on === b.on &&
    a.subtitle === b.subtitle &&
    a.systemImage === b.systemImage &&
    a.destructive === b.destructive &&
    a.disabled === b.disabled &&
    a.keepsMenuOpen === b.keepsMenuOpen
  );
}

export function sameAction(a: NavigationAction, b: NavigationAction): boolean {
  return (
    a.id === b.id &&
    a.title === b.title &&
    a.systemImage === b.systemImage &&
    a.tintColor === b.tintColor &&
    a.accessibilityLabel === b.accessibilityLabel &&
    a.pinOutsideDuoMore === b.pinOutsideDuoMore
  );
}

export function sameMenuItem(a: NavigationMenuItem, b: NavigationMenuItem): boolean {
  return (
    a.id === b.id &&
    a.title === b.title &&
    a.systemImage === b.systemImage &&
    a.subtitle === b.subtitle &&
    a.destructive === b.destructive &&
    a.disabled === b.disabled &&
    a.on === b.on
  );
}

function toNativeMenuItem(item: MenuItem, id = item.id): NavigationMenuItem {
  return {
    id,
    title: item.title,
    systemImage: item.icon,
    ...(item.subtitle === undefined ? {} : { subtitle: item.subtitle }),
    destructive: item.destructive === true,
    disabled: item.disabled === true,
    on: item.selected === true,
  };
}

export function encodeNavigationBarItems(input: {
  readonly platformOs: "ios" | "android" | string;
  readonly actions?: ReadonlyArray<NavigationAction>;
  readonly menu?: { readonly title: string; readonly items: ReadonlyArray<MenuItem> };
  readonly menus?: ReadonlyArray<HeaderMenu>;
  readonly menusFirst?: boolean;
  readonly androidMenuButtons?: boolean;
  readonly inspectorCloseTitle?: string | null;
}): {
  readonly effectiveActions: NavigationAction[];
  readonly effectiveMenuItems: NavigationMenuItem[];
  readonly effectiveMenuTitle: string | undefined;
  readonly allMenuLookup: ReadonlyArray<MenuItem>;
} {
  const visibleMenus = (input.menus ?? []).filter((entry) => entry.items.length > 0);
  const isInlineMenu = (entry: HeaderMenu) =>
    input.platformOs === "ios" || input.androidMenuButtons === true || entry.androidInline === true;
  const inlineMenus = visibleMenus.filter(isInlineMenu);
  const overflowMenus = visibleMenus.filter((entry) => !isInlineMenu(entry));
  const inlineMenuActions: NavigationAction[] = inlineMenus.map((entry) => ({
    id: `__menu__:${entry.id}`,
    title: entry.title,
    systemImage: entry.icon,
    ...(entry.tintColor === undefined ? {} : { tintColor: entry.tintColor }),
    ...(entry.accessibilityLabel === undefined
      ? {}
      : { accessibilityLabel: entry.accessibilityLabel }),
    ...(entry.pinOutsideDuoMore === undefined
      ? {}
      : { pinOutsideDuoMore: entry.pinOutsideDuoMore }),
  }));
  const rawActions = input.actions ?? [];
  const pinnedActions = rawActions.filter((item) => item.pinOutsideDuoMore === true);
  const regularActions = rawActions.filter((item) => item.pinOutsideDuoMore !== true);
  const pinnedInlineMenuActions = inlineMenuActions.filter(
    (item) => item.pinOutsideDuoMore === true,
  );
  const regularInlineMenuActions = inlineMenuActions.filter(
    (item) => item.pinOutsideDuoMore !== true,
  );
  const hasInspectorClose =
    input.inspectorCloseTitle !== undefined &&
    input.inspectorCloseTitle !== null &&
    rawActions.some((item) => item.id === "inspector-close") !== true;

  const effectiveActions: NavigationAction[] = [
    ...pinnedActions,
    ...pinnedInlineMenuActions,
    ...(input.menusFirst === true ? regularInlineMenuActions : []),
    ...regularActions,
    ...(input.menusFirst === true ? [] : regularInlineMenuActions),
    ...(hasInspectorClose
      ? [{ id: "inspector-close", title: input.inspectorCloseTitle!, systemImage: "xmark" }]
      : []),
  ];
  const allMenuLookup: ReadonlyArray<MenuItem> = [
    ...(input.menu === undefined ? [] : input.menu.items),
    ...visibleMenus.flatMap((entry) => entry.items),
  ];
  const effectiveMenuItems: NavigationMenuItem[] = [
    ...(input.menu === undefined ? [] : input.menu.items.map((item) => toNativeMenuItem(item))),
    ...inlineMenus.flatMap((entry) =>
      entry.items.map((item) => toNativeMenuItem(item, `__menu__:${entry.id}:${item.id}`)),
    ),
    ...overflowMenus.flatMap((entry) => entry.items.map((item) => toNativeMenuItem(item))),
  ];
  const effectiveMenuTitle = input.menu?.title ?? overflowMenus[0]?.title;
  return { effectiveActions, effectiveMenuItems, effectiveMenuTitle, allMenuLookup };
}
