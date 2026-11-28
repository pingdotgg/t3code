import { type NavigationAction, NavigationBarItems, type NavigationFilter } from "app-t3uikit";
import { useEffect, useRef } from "react";
import { registerView, type SharedViewProps, viewPropsSetters } from "react-nitro-renderer";

interface NativeProps extends SharedViewProps {
  searchPlaceholder?: string;
  filters?: NavigationFilter[];
  actions?: NavigationAction[];
}

declare module "react-nitro-renderer" {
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
});

export type { NavigationAction, NavigationFilter };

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
  /** Header buttons, left to right. */
  readonly actions?: {
    readonly items: ReadonlyArray<NavigationAction>;
    readonly onSelect: (id: string) => void;
  };
}) {
  const { search, filters, actions } = props;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Drops a pending search when the screen leaves.
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );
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
      actions={actions === undefined ? [] : [...actions.items]}
      ref={(view) => {
        if (view === null) return;
        view.setOnSearchTextChanged(onSearch);
        view.setOnFilterSelected(filters?.onSelect);
        view.setOnActionSelected(actions?.onSelect);
        return () => {
          view.setOnSearchTextChanged(undefined);
          view.setOnFilterSelected(undefined);
          view.setOnActionSelected(undefined);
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
