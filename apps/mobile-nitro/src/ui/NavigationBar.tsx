import {
  type NavigationAction,
  NavigationBarItems,
  type NavigationFilter,
  type NavigationMenuItem,
} from "app-t3uikit";
import { msg } from "gt-i18n";
import { useEffect, useRef } from "react";
import { registerView, type SharedViewProps, viewPropsSetters } from "nitro-ui-renderer";

import { useMessages } from "../i18n/messages.ts";
import { useInspectorPane } from "../navigation/splitView.ts";
import { useTheme } from "./theme.ts";

interface NativeProps extends SharedViewProps {
  statusTitle?: string;
  statusProgress?: boolean;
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
  statusColor: (view, value) => {
    view.statusColor = value ?? "";
  },
  statusIconColor: (view, value) => {
    view.statusIconColor = value ?? "";
  },
});

export type { NavigationAction, NavigationFilter };

/** One row of the bar's "more" menu; `onPress` runs when it is chosen. */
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
     * appears); `progress` shows a spinner instead of the offline symbol.
     */
    readonly status?: {
      readonly label: string;
      readonly progress: boolean;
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
  /** Takes the tab bar's compose button while the iPhone Duo's rail holds the tabs. */
  readonly railCompose?: boolean;
  /** UIKit's material bar background in every scroll state, for flipped lists. */
  readonly materialBackground?: boolean;
  /**
   * How the bar hides on scroll (iOS 27). "never" by default: like apps/mobile on the Duo, only the
   * thread minimizes; on lists the shrinking safe area fought the bar and stuttered every frame.
   */
  readonly minimization?: "automatic" | "scrollUp" | "never";
  /** Omit the automatic Close button when rendered inside the native Inspector column. */
  readonly hideInspectorClose?: boolean;
}) {
  const { search, filters, actions, title, menu } = props;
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
  const hasInspectorClose =
    inspectorPane !== null &&
    !props.hideInspectorClose &&
    actions?.items.some((item) => item.id === "inspector-close") !== true;
  const effectiveActions: NavigationAction[] = [
    ...(actions === undefined ? [] : actions.items),
    ...(hasInspectorClose
      ? [{ id: "inspector-close", title: m(msg("Close")), systemImage: "xmark" }]
      : []),
  ];
  const onAction = (id: string) => {
    if (id === "inspector-close" && inspectorPane !== null) {
      inspectorPane.close();
      return;
    }
    const item = menu?.items.find((entry) => entry.id === id);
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
  return (
    <NativeNavigationBar
      layout={{ position: "absolute", width: 0, height: 0 }}
      {...(search === undefined ? {} : { searchPlaceholder: search.placeholder })}
      filters={filters === undefined ? [] : [...filters.items]}
      actions={effectiveActions}
      menuItems={
        menu === undefined
          ? []
          : menu.items.map((item) => ({
              id: item.id,
              title: item.title,
              systemImage: item.icon,
              ...(item.subtitle === undefined ? {} : { subtitle: item.subtitle }),
              destructive: item.destructive === true,
              disabled: item.disabled === true,
              on: item.selected === true,
            }))
      }
      {...(menu === undefined ? {} : { menuTitle: menu.title })}
      {...(title === undefined ? {} : { leadingTitle: title.text })}
      {...(title?.subtitle === undefined ? {} : { leadingSubtitle: title.subtitle })}
      leadingTitleBrand={title?.brand ?? false}
      titleMenu={title?.menu === undefined ? [] : [...title.menu.items]}
      railCompose={props.railCompose ?? false}
      materialBackground={props.materialBackground ?? false}
      minimization={props.minimization ?? "never"}
      statusTitle={
        title?.status === undefined || title.status.label === "" ? undefined : title.status.label
      }
      statusProgress={title?.status?.progress ?? false}
      statusColor={theme.muted}
      statusIconColor={theme.iconMuted}
      ref={(view) => {
        if (view === null) return;
        view.setOnSearchTextChanged(onSearch);
        view.setOnFilterSelected(filters?.onSelect);
        view.setOnActionSelected(
          effectiveActions.length === 0 && menu === undefined ? undefined : onAction,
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

/** One exclusive section of a filter menu, typed by its values. */
export type FilterGroup = {
  readonly items: ReadonlyArray<NavigationFilter>;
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

/** The filter menu for several groups. */
export function filterMenu(groups: ReadonlyArray<FilterGroup>) {
  return {
    items: groups.flatMap((group) => group.items),
    onSelect: (id: string) => {
      groups.some((group) => group.select(id));
    },
  };
}
