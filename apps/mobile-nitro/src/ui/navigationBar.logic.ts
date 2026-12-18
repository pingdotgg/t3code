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
  const isInlineMenu = (entry: HeaderMenu) =>
    input.platformOs === "ios" || input.androidMenuButtons === true || entry.androidInline === true;
  const pinnedActions: NavigationAction[] = [];
  const regularActions: NavigationAction[] = [];
  let hasExistingInspectorClose = false;
  for (const item of input.actions ?? []) {
    if (item.id === "inspector-close") hasExistingInspectorClose = true;
    if (item.pinOutsideDuoMore === true) pinnedActions.push(item);
    else regularActions.push(item);
  }
  const pinnedInlineMenuActions: NavigationAction[] = [];
  const regularInlineMenuActions: NavigationAction[] = [];
  const allMenuLookup: MenuItem[] = input.menu === undefined ? [] : [...input.menu.items];
  const effectiveMenuItems: NavigationMenuItem[] =
    input.menu === undefined ? [] : input.menu.items.map((item) => toNativeMenuItem(item));
  const overflowMenuItems: NavigationMenuItem[] = [];
  let firstOverflowTitle: string | undefined;
  for (const entry of input.menus ?? []) {
    if (entry.items.length === 0) continue;
    allMenuLookup.push(...entry.items);
    if (isInlineMenu(entry)) {
      const action: NavigationAction = {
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
      };
      if (action.pinOutsideDuoMore === true) pinnedInlineMenuActions.push(action);
      else regularInlineMenuActions.push(action);
      for (const item of entry.items) {
        effectiveMenuItems.push(toNativeMenuItem(item, `__menu__:${entry.id}:${item.id}`));
      }
    } else {
      firstOverflowTitle ??= entry.title;
      for (const item of entry.items) {
        overflowMenuItems.push(toNativeMenuItem(item));
      }
    }
  }
  if (overflowMenuItems.length > 0) {
    effectiveMenuItems.push(...overflowMenuItems);
  }
  const hasInspectorClose =
    input.inspectorCloseTitle !== undefined &&
    input.inspectorCloseTitle !== null &&
    !hasExistingInspectorClose;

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
  const effectiveMenuTitle = input.menu?.title ?? firstOverflowTitle;
  return { effectiveActions, effectiveMenuItems, effectiveMenuTitle, allMenuLookup };
}
