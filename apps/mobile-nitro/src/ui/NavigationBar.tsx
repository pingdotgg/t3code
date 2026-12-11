import {
  type NavigationAction,
  NavigationBarItems,
  type NavigationFilter,
  type NavigationMenuItem,
} from "app-t3uikit";
import { msg } from "gt-i18n";
import { useEffect, useRef } from "react";
import { Platform } from "nitro-ui-core";
import { registerView, type SharedViewProps, viewPropsSetters } from "nitro-ui-renderer";

import { useMessages } from "../i18n/messages.ts";
import { useInspectorPane } from "../navigation/splitView.ts";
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

const NativeNavigationBar = registerView("NavigationBarItems", () => new NavigationBarItems(), {
  ...viewPropsSetters,
  searchPlaceholder: (view, value) => {
    view.searchPlaceholder = value;
  },
  filters: (view, value) => {
    view.filters = value ?? [];
  },
  actions: (view, value) => {
    view.actions = value ?? [];
  },
  menuItems: (view, value) => {
    view.menuItems = value ?? [];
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
    view.titleMenu = value ?? [];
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
    readonly onSelect: (id: string) => void;
  };
  /** An ellipsis button after `actions` with a native menu, like apps/mobile's AppBar menus. */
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
  const { search, filters, actions, title, menu, menus } = props;
  const inspectorPane = useInspectorPane();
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
  // Inactive backgrounded inspector panes must not compete for the inspector navigation bar.
  if (inspectorPane !== null && !inspectorPane.active) {
    return null;
  }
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
  const hasInspectorClose =
    inspectorPane !== null &&
    !props.hideInspectorClose &&
    actions?.items.some((item) => item.id === "inspector-close") !== true;
  const effectiveActions: NavigationAction[] = [
    ...(props.menusFirst === true ? inlineMenuActions : []),
    ...(actions === undefined ? [] : actions.items),
    ...(props.menusFirst === true ? [] : inlineMenuActions),
    ...(hasInspectorClose
      ? [{ id: "inspector-close", title: m(msg("Close")), systemImage: "xmark" }]
      : []),
  ];
  const allMenuLookup: ReadonlyArray<MenuItem> = [
    ...(menu === undefined ? [] : menu.items),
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
    ...(menu === undefined ? [] : menu.items.map((item) => toNativeMenuItem(item))),
    ...(encodeInlineMenus
      ? visibleMenus.flatMap((entry) =>
          entry.items.map((item) => toNativeMenuItem(item, `__menu__:${entry.id}:${item.id}`)),
        )
      : visibleMenus.flatMap((entry) => entry.items.map((item) => toNativeMenuItem(item)))),
  ];
  const effectiveMenuTitle =
    menu?.title ?? (encodeInlineMenus ? undefined : visibleMenus[0]?.title);
  const onAction = (id: string) => {
    if (id === "inspector-close" && inspectorPane !== null) {
      inspectorPane.close();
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
          if (search.debounceMs === undefined) return search.onChange(text);
          timer.current = setTimeout(() => search.onChange(text), search.debounceMs);
        };
  const baseMinimization = props.minimization ?? "never";
  const nativeMinimization =
    Platform.OS === "ios" && props.itemStyle === "standard"
      ? `${baseMinimization}:standard`
      : baseMinimization;
  return (
    <NativeNavigationBar
      layout={{ position: "absolute", width: 0, height: 0 }}
      {...(search === undefined ? {} : { searchPlaceholder: search.placeholder })}
      filters={filters === undefined ? [] : [...filters.items]}
      actions={effectiveActions}
      menuItems={effectiveMenuItems}
      {...(effectiveMenuTitle === undefined ? {} : { menuTitle: effectiveMenuTitle })}
      {...(title === undefined ? {} : { leadingTitle: title.text })}
      {...(title?.subtitle === undefined ? {} : { leadingSubtitle: title.subtitle })}
      leadingTitleBrand={title?.brand ?? false}
      titleMenu={title?.menu === undefined ? [] : [...title.menu.items]}
      railCompose={props.railCompose ?? false}
      materialBackground={props.materialBackground ?? false}
      minimization={nativeMinimization}
      statusTitle={
        title?.status === undefined || title.status.label === "" ? undefined : title.status.label
      }
      statusProgress={title?.status?.progress ?? false}
      statusSymbol={title?.status?.syncing ? "arrow.triangle.2.circlepath" : ""}
      statusColor={title?.status?.syncing ? theme.primaryText : theme.muted}
      statusIconColor={title?.status?.syncing ? theme.primaryText : theme.iconMuted}
      ref={(view) => {
        if (view === null) return;
        view.setOnSearchTextChanged(onSearch);
        view.setOnFilterSelected(filters?.onSelect);
        view.setOnActionSelected(
          effectiveActions.length === 0 && effectiveMenuItems.length === 0 ? undefined : onAction,
        );
        view.setOnTitleMenuSelected(title?.menu?.onSelect);
        view.setOnStatusTitlePressed(title?.status?.onPress);
        return () => {
          view.setOnSearchTextChanged(undefined);
          view.setOnFilterSelected(undefined);
          view.setOnActionSelected(undefined);
          view.setOnTitleMenuSelected(undefined);
          view.setOnStatusTitlePressed(undefined);
        };
      }}
    />
  );
}

/** One section of a filter menu, typed by its values. */
export type FilterGroup = {
  readonly items: ReadonlyArray<NavigationFilter>;
  /** The chip's label when no single chosen item names the selection. */
  readonly label?: string;
  readonly select: (id: string) => boolean;
};

export function filterGroup<Value extends string>(
  title: string,
  options: ReadonlyArray<{ readonly value: Value; readonly label: string }>,
  selected: Value,
  onSelect: (value: Value) => void,
): FilterGroup {
  const id = (value: string) => `${title}:${value}`;
  return {
    items: options.map((option) => ({
      id: id(option.value),
      title: option.label,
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

/** A section where several values can be on at once; its first item clears them all. */
export function multiFilterGroup<Value extends string>(
  title: string,
  allLabel: string,
  options: ReadonlyArray<{ readonly value: Value; readonly label: string }>,
  selected: ReadonlyArray<Value>,
  onChange: (values: ReadonlyArray<Value>) => void,
  countLabel: (count: number) => string,
): FilterGroup {
  const allId = `${title}:all`;
  const id = (value: string) => `${title}:${JSON.stringify(value)}`;
  return {
    items: [
      { id: allId, title: allLabel, group: title, on: selected.length === 0 },
      ...options.map((option) => ({
        id: id(option.value),
        title: option.label,
        group: title,
        on: selected.includes(option.value),
      })),
    ],
    ...(selected.length > 1 ? { label: countLabel(selected.length) } : {}),
    select: (chosen) => {
      if (chosen === allId) {
        onChange([]);
        return true;
      }
      const option = options.find((candidate) => id(candidate.value) === chosen);
      if (option === undefined) return false;
      onChange(
        selected.includes(option.value)
          ? selected.filter((value) => value !== option.value)
          : [...selected, option.value],
      );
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
