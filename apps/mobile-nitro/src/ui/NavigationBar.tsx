import {
  type NavigationAction,
  NavigationBarItems,
  type NavigationFilter,
  type NavigationMenuItem,
} from "app-t3uikit";
import { iosThreadMenuTitle } from "@t3tools/client-runtime/mobile-thread-title";
import { msg } from "gt-i18n";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Platform } from "nitro-ui-core";
import { registerView, type SharedViewProps, viewPropsSetters } from "nitro-ui-renderer";

import { useMessages } from "../i18n/messages.ts";
import { useInspectorPane } from "../navigation/splitView.ts";
import { useIOSChromePosture } from "./chromePosture.ts";
import { useTheme } from "./theme.ts";

interface NativeProps extends SharedViewProps {
  statusTitle?: string;
  statusProgress?: boolean;
  statusSymbol?: string;
  statusColor?: string;
  statusIconColor?: string;
  searchPlaceholder?: string;
  filters?: NavigationFilter[];
  actions?: NavigationAction[];
  menuItems?: NavigationMenuItem[];
  menuTitle?: string;
  leadingTitle?: string;
  leadingTitleBrand?: boolean;
  leadingSubtitle?: string;
  titleMenu?: NavigationFilter[];
  railCompose?: boolean;
  materialBackground?: boolean;
  minimization?: string;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    NavigationBarItems: { view: NavigationBarItems; props: NativeProps };
  }
}

function sameArray<T>(
  prev: ReadonlyArray<T> | undefined,
  next: ReadonlyArray<T>,
  equal: (a: T, b: T) => boolean,
): boolean {
  if (prev === undefined || prev.length !== next.length) return false;
  for (let index = 0; index < next.length; index += 1) {
    if (!equal(prev[index]!, next[index]!)) return false;
  }
  return true;
}

function sameFilter(a: NavigationFilter, b: NavigationFilter): boolean {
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

function sameAction(a: NavigationAction, b: NavigationAction): boolean {
  return a.id === b.id && a.title === b.title && a.systemImage === b.systemImage;
}

function sameMenuItem(a: NavigationMenuItem, b: NavigationMenuItem): boolean {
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

const lastFilters = new WeakMap<NavigationBarItems, ReadonlyArray<NavigationFilter>>();
const lastActions = new WeakMap<NavigationBarItems, ReadonlyArray<NavigationAction>>();
const lastMenuItems = new WeakMap<NavigationBarItems, ReadonlyArray<NavigationMenuItem>>();
const lastTitleMenu = new WeakMap<NavigationBarItems, ReadonlyArray<NavigationFilter>>();

const NativeNavigationBar = registerView("NavigationBarItems", () => new NavigationBarItems(), {
  ...viewPropsSetters,
  searchPlaceholder: (view, value) => {
    view.searchPlaceholder = value;
  },
  filters: (view, value) => {
    const next = value ?? [];
    if (sameArray(lastFilters.get(view), next, sameFilter)) return;
    lastFilters.set(view, next);
    view.filters = next;
  },
  actions: (view, value) => {
    const next = value ?? [];
    if (sameArray(lastActions.get(view), next, sameAction)) return;
    lastActions.set(view, next);
    view.actions = next;
  },
  menuItems: (view, value) => {
    const next = value ?? [];
    if (sameArray(lastMenuItems.get(view), next, sameMenuItem)) return;
    lastMenuItems.set(view, next);
    view.menuItems = next;
  },
  menuTitle: (view, value) => {
    view.menuTitle = value;
  },
  leadingTitle: (view, value) => {
    view.leadingTitle = value;
  },
  leadingTitleBrand: (view, value) => {
    view.leadingTitleBrand = value ?? false;
  },
  leadingSubtitle: (view, value) => {
    view.leadingSubtitle = value;
  },
  titleMenu: (view, value) => {
    const next = value ?? [];
    if (sameArray(lastTitleMenu.get(view), next, sameFilter)) return;
    lastTitleMenu.set(view, next);
    view.titleMenu = next;
  },
  railCompose: (view, value) => {
    view.railCompose = value ?? false;
  },
  materialBackground: (view, value) => {
    view.materialBackground = value ?? false;
  },
  minimization: (view, value) => {
    view.minimization = value ?? "never";
  },
  statusTitle: (view, value) => {
    view.statusTitle = value;
  },
  statusProgress: (view, value) => {
    view.statusProgress = value ?? false;
  },
  statusSymbol: (view, value) => {
    view.statusSymbol = value ?? "";
  },
  statusColor: (view, value) => {
    view.statusColor = value ?? "";
  },
  statusIconColor: (view, value) => {
    view.statusIconColor = value ?? "";
  },
});

const CONFIRM_ACTION = "__confirm__";
const BAR_LAYOUT = { position: "absolute", width: 0, height: 0 } as const;

export type { NavigationAction, NavigationFilter };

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
};

/**
 * The screen's native navigation bar, like apps/mobile's headers: inline title, a search field
 * in the bar (iOS 26 integrated search, allowed into the toolbar) and a filter menu.
 */
export function NavigationBar(props: {
  readonly search?: {
    readonly placeholder: string;
    readonly onChange: (text: string) => void;
    /** Waits this long after the last keystroke, for searches that ask the server. */
    readonly debounceMs?: number;
    /** Reports a blank field without the wait, so typing again at once cannot keep the old search. */
    readonly clearsAtOnce?: boolean;
    /** Called with true when the field opens and false when it closes. */
    readonly onActiveChange?: (active: boolean) => void;
    /** Called with the field's text when the keyboard's Search key is pressed. */
    readonly onSubmit?: (text: string) => void;
    /** Lets the screen fill this bar's field. */
    readonly field?: SearchField;
  };
  readonly filters?: {
    readonly items: ReadonlyArray<NavigationFilter>;
    readonly onSelect: (id: string) => void;
  };
  /**
   * A leading-aligned title, like apps/mobile's tab roots; `brand` draws the wordmark, and a
   * `menu` makes it a dropdown (one exclusive group).
   */
  readonly title?: {
    readonly text: string;
    readonly subtitle?: string;
    readonly brand?: boolean;
    /** The pane's width, so an iPhone's bar can keep room for a title among its buttons. */
    readonly paneWidth?: number;
    readonly menu?: {
      readonly items: ReadonlyArray<NavigationFilter>;
      readonly onSelect: (id: string) => void;
    };
    /**
     * apps/mobile's workspace connection status, shown in the title's place (fading in when it
     * appears); `progress` shows a spinner instead of the offline symbol, and `syncing` shows
     * the label in the accent color with a sync symbol.
     */
    readonly status?: {
      readonly label: string;
      readonly progress: boolean;
      readonly syncing: boolean;
      readonly onPress: () => void;
    };
  };
  /** Header buttons, left to right. */
  readonly actions?: {
    readonly items: ReadonlyArray<NavigationAction>;
    /** Ids that may move into `menu` when a narrow bar has too many buttons. */
    readonly foldable?: ReadonlyArray<string>;
    readonly onSelect: (id: string) => void;
  };
  /**
   * The page's Save, last in the bar on a pushed page or a sheet's root. The native bar can't dim a
   * button, so a disabled one is left out, and `busyLabel` replaces it with a spinner and that
   * label in the title's place.
   */
  readonly confirm?: {
    readonly label: string;
    /** Goes on to another page, so it isn't drawn as a checkmark, which says it is done. */
    readonly forward?: boolean;
    readonly onPress: () => void;
    readonly disabled?: boolean;
    readonly busyLabel?: string | undefined;
  };
  /**
   * An ellipsis button after `actions` with a native menu, like apps/mobile's AppBar menus. No
   * items, no button; Android still uses the title for the overflow that `menus` merge into.
   */
  readonly menu?: { readonly title: string; readonly items: ReadonlyArray<MenuItem> };
  /**
   * Dedicated icon menu buttons placed right of `actions` (e.g. Thread's Git and Terminal menus),
   * sharing one iOS 26 Liquid Glass pill like apps/mobile's AppBar.
   */
  readonly menus?: ReadonlyArray<HeaderMenu>;
  /** Places `menus` left of `actions`, as apps/mobile's bar lays a draft's Git menu out. */
  readonly menusFirst?: boolean;
  /** Android: each of `menus` gets its own button, as on iOS, instead of joining the overflow. */
  readonly androidMenuButtons?: boolean;
  /** Takes the tab bar's compose button while the iPhone Duo's rail holds the tabs, or iPad detail bar. */
  readonly railCompose?: boolean;
  /** UIKit's material bar background in every scroll state, for flipped lists. */
  readonly materialBackground?: boolean;
  /**
   * How the bar hides on scroll (iOS 27). "never" by default: like apps/mobile on the Duo, only the
   * thread minimizes; on lists the shrinking safe area fought the bar and stuttered every frame.
   */
  readonly minimization?: "automatic" | "scrollUp" | "never";
  /** iOS 26 navigation item style: "editor" (leading title, default) or "standard" (centered, Settings/Usage). */
  readonly itemStyle?: "editor" | "standard";
  /** Omit the automatic Close button when rendered inside the native Inspector column. */
  readonly hideInspectorClose?: boolean;
}) {
  const { search, filters, actions, title, menu, menus, confirm } = props;
  const inspectorPane = useInspectorPane();
  const posture = useIOSChromePosture();
  const m = useMessages();
  const theme = useTheme();
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Drops a pending search when the screen leaves.
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );
  const visibleMenus = (menus ?? []).filter((entry) => entry.items.length > 0);
  const encodeInlineMenus =
    (Platform.OS === "ios" || props.androidMenuButtons === true) && visibleMenus.length > 0;
  const inlineMenuActions: NavigationAction[] = encodeInlineMenus
    ? visibleMenus.map((entry) => ({
        id: `__menu__:${entry.id}`,
        title: entry.title,
        systemImage: entry.icon,
      }))
    : [];
  const paneWidth =
    Platform.OS === "ios" && !posture.startsWith("duo") ? title?.paneWidth : undefined;
  const actionItems = actions?.items ?? [];
  // Like apps/mobile's AppBar: a fourth button leaves an iPhone's title one letter wide.
  const folds =
    paneWidth !== undefined &&
    paneWidth < 600 &&
    menu !== undefined &&
    menu.items.length > 0 &&
    actionItems.length + visibleMenus.length + 1 > 3;
  const isFolded = (action: NavigationAction) =>
    folds && actions?.foldable?.includes(action.id) === true;
  const overflowItems: ReadonlyArray<MenuItem> = [
    ...(menu?.items ?? []),
    ...actionItems.filter(isFolded).map((action) => ({
      id: action.id,
      title: action.title,
      icon: action.systemImage,
      onPress: () => actions?.onSelect(action.id),
    })),
  ];
  const hasInspectorClose =
    inspectorPane !== null &&
    !props.hideInspectorClose &&
    actions?.items.some((item) => item.id === "inspector-close") !== true;
  const effectiveActions: NavigationAction[] = [
    ...(props.menusFirst === true ? inlineMenuActions : []),
    ...actionItems.filter((action) => !isFolded(action)),
    ...(props.menusFirst === true ? [] : inlineMenuActions),
    ...(confirm === undefined || confirm.disabled === true || confirm.busyLabel !== undefined
      ? []
      : [
          {
            id: CONFIRM_ACTION,
            title: confirm.label,
            systemImage: confirm.forward === true ? "arrow.right" : "checkmark",
          },
        ]),
    ...(hasInspectorClose
      ? [{ id: "inspector-close", title: m(msg("Close")), systemImage: "xmark" }]
      : []),
  ];
  const allMenuLookup: ReadonlyArray<MenuItem> = [
    ...overflowItems,
    ...visibleMenus.flatMap((entry) => entry.items),
  ];
  const toNativeMenuItem = (item: MenuItem, id = item.id): NavigationMenuItem => ({
    id,
    title: item.title,
    systemImage: item.icon,
    ...(item.subtitle === undefined ? {} : { subtitle: item.subtitle }),
    destructive: item.destructive === true,
    disabled: item.disabled === true,
    on: item.selected === true,
  });
  const effectiveMenuItems: NavigationMenuItem[] = [
    ...overflowItems.map((item) => toNativeMenuItem(item)),
    ...(encodeInlineMenus
      ? visibleMenus.flatMap((entry) =>
          entry.items.map((item) => toNativeMenuItem(item, `__menu__:${entry.id}:${item.id}`)),
        )
      : visibleMenus.flatMap((entry) => entry.items.map((item) => toNativeMenuItem(item)))),
  ];
  const effectiveMenuTitle =
    encodeInlineMenus && overflowItems.length === 0
      ? undefined
      : (menu?.title ?? visibleMenus[0]?.title);
  const titleText =
    title?.menu !== undefined && paneWidth !== undefined
      ? iosThreadMenuTitle(
          title.text,
          title.subtitle ?? "",
          paneWidth,
          effectiveActions.length + Number(overflowItems.length > 0),
        )
      : { title: title?.text, subtitle: title?.subtitle };
  const onAction = (id: string) => {
    if (id === "inspector-close" && inspectorPane !== null) {
      inspectorPane.close();
      return;
    }
    if (id === CONFIRM_ACTION) {
      confirm?.onPress();
      return;
    }
    const item = allMenuLookup.find((entry) => entry.id === id);
    if (item !== undefined) item.onPress();
    else actions?.onSelect(id);
  };
  const onSearch =
    search === undefined
      ? undefined
      : (text: string) => {
          if (timer.current !== null) clearTimeout(timer.current);
          if (search.debounceMs === undefined || (search.clearsAtOnce && !text.trim())) {
            return search.onChange(text);
          }
          timer.current = setTimeout(() => search.onChange(text), search.debounceMs);
        };
  const baseMinimization = props.minimization ?? "never";
  const nativeMinimization =
    Platform.OS === "ios" && props.itemStyle === "standard"
      ? `${baseMinimization}:standard`
      : baseMinimization;
  const hasSearch = search !== undefined;
  const hasSearchActive = search?.onActiveChange !== undefined;
  const hasSearchSubmit = search?.onSubmit !== undefined;
  const hasFilters = filters?.onSelect !== undefined;
  const hasActions = effectiveActions.length > 0 || effectiveMenuItems.length > 0;
  const hasTitleMenu = title?.menu?.onSelect !== undefined;
  const hasStatusPress = title?.status?.onPress !== undefined;
  const searchField = search?.field;
  const handlersRef = useRef({
    onSearch,
    onSearchActive: search?.onActiveChange,
    onSearchSubmit: search?.onSubmit,
    onFilter: filters?.onSelect,
    onAction,
    onTitleMenu: title?.menu?.onSelect,
    onStatusPress: title?.status?.onPress,
  });
  useLayoutEffect(() => {
    handlersRef.current = {
      onSearch,
      onSearchActive: search?.onActiveChange,
      onSearchSubmit: search?.onSubmit,
      onFilter: filters?.onSelect,
      onAction,
      onTitleMenu: title?.menu?.onSelect,
      onStatusPress: title?.status?.onPress,
    };
  });
  const bindBar = useCallback(
    (view: NavigationBarItems | null) => {
      if (view === null) return;
      view.setOnSearchTextChanged(
        hasSearch ? (text) => handlersRef.current.onSearch?.(text) : undefined,
      );
      view.setOnSearchActiveChanged(
        hasSearchActive ? (active) => handlersRef.current.onSearchActive?.(active) : undefined,
      );
      view.setOnSearchSubmitted(
        hasSearchSubmit ? (text) => handlersRef.current.onSearchSubmit?.(text) : undefined,
      );
      searchField?.attach(view);
      view.setOnFilterSelected(hasFilters ? (id) => handlersRef.current.onFilter?.(id) : undefined);
      view.setOnActionSelected(hasActions ? (id) => handlersRef.current.onAction(id) : undefined);
      view.setOnTitleMenuSelected(
        hasTitleMenu ? (id) => handlersRef.current.onTitleMenu?.(id) : undefined,
      );
      view.setOnStatusTitlePressed(
        hasStatusPress ? () => handlersRef.current.onStatusPress?.() : undefined,
      );
      return () => {
        view.setOnSearchTextChanged(undefined);
        view.setOnSearchActiveChanged(undefined);
        view.setOnSearchSubmitted(undefined);
        searchField?.detach(view);
        view.setOnFilterSelected(undefined);
        view.setOnActionSelected(undefined);
        view.setOnTitleMenuSelected(undefined);
        view.setOnStatusTitlePressed(undefined);
      };
    },
    [
      hasSearch,
      hasSearchActive,
      hasSearchSubmit,
      hasFilters,
      hasActions,
      hasTitleMenu,
      hasStatusPress,
      searchField,
    ],
  );
  // Inactive backgrounded inspector panes must not compete for the inspector navigation bar.
  if (inspectorPane !== null && !inspectorPane.active) {
    return null;
  }
  return (
    <NativeNavigationBar
      layout={BAR_LAYOUT}
      {...(search === undefined ? {} : { searchPlaceholder: search.placeholder })}
      filters={filters === undefined ? [] : [...filters.items]}
      actions={effectiveActions}
      menuItems={effectiveMenuItems}
      {...(effectiveMenuTitle === undefined ? {} : { menuTitle: effectiveMenuTitle })}
      {...(titleText.title === undefined ? {} : { leadingTitle: titleText.title })}
      {...(titleText.subtitle === undefined ? {} : { leadingSubtitle: titleText.subtitle })}
      leadingTitleBrand={title?.brand ?? false}
      titleMenu={title?.menu === undefined ? [] : [...title.menu.items]}
      railCompose={props.railCompose ?? false}
      materialBackground={props.materialBackground ?? false}
      minimization={nativeMinimization}
      statusTitle={
        confirm?.busyLabel ??
        (title?.status === undefined || title.status.label === "" ? undefined : title.status.label)
      }
      statusProgress={confirm?.busyLabel !== undefined || (title?.status?.progress ?? false)}
      statusSymbol={title?.status?.syncing ? "arrow.triangle.2.circlepath" : ""}
      statusColor={title?.status?.syncing ? theme.primaryText : theme.muted}
      statusIconColor={title?.status?.syncing ? theme.primaryText : theme.iconMuted}
      ref={bindBar}
    />
  );
}

export interface SearchField {
  readonly attach: (view: NavigationBarItems) => void;
  readonly detach: (view: NavigationBarItems) => void;
  /**
   * Fills the search field, which then reports the text like typing would. A closed Android field
   * takes and reports it on opening.
   */
  readonly setText: (text: string) => void;
}

export function useSearchField(): SearchField {
  const [field] = useState(() => {
    let current: NavigationBarItems | null = null;
    return {
      attach: (view: NavigationBarItems) => {
        current = view;
      },
      detach: (view: NavigationBarItems) => {
        if (current === view) current = null;
      },
      setText: (text: string) => current?.setSearchText(text),
    };
  });
  return field;
}

/** One exclusive section of a filter menu, typed by its values. */
export type FilterGroup = {
  readonly items: ReadonlyArray<NavigationFilter>;
  readonly select: (id: string) => boolean;
};

export function filterGroup<Value extends string>(
  title: string,
  options: ReadonlyArray<{
    readonly value: Value;
    readonly label: string;
    readonly subtitle?: string | undefined;
    readonly systemImage?: string;
  }>,
  selected: Value,
  onSelect: (value: Value) => void,
): FilterGroup {
  const id = (value: string) => `${title}:${value}`;
  return {
    items: options.map((option) => ({
      id: id(option.value),
      title: option.label,
      subtitle: option.subtitle,
      systemImage: option.systemImage,
      group: title,
      on: option.value === selected,
    })),
    select: (chosen) => {
      const option = options.find((candidate) => id(candidate.value) === chosen);
      if (option === undefined) return false;
      onSelect(option.value);
      return true;
    },
  };
}

/** The filter menu for several groups. */
export function filterMenu(groups: ReadonlyArray<FilterGroup>) {
  return {
    items: groups.flatMap((group) => group.items),
    onSelect: (id: string) => {
      groups.some((group) => group.select(id));
    },
  };
}
