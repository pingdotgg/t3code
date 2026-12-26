import { type SwipeAction, SwipeActionsView } from "app-t3uikit";
import { type ReactNode, useCallback, useLayoutEffect, useRef } from "react";
import { Platform } from "nitro-ui-core";
import { registerView, type SharedViewProps, viewPropsSetters } from "nitro-ui-renderer";

import { flattenMenu, type MenuEntry } from "./ContextMenu.tsx";
import { type Theme, useTheme } from "./theme.ts";

interface NativeProps extends SharedViewProps {
  actions?: SwipeAction[];
  hasActions?: boolean;
  compact?: boolean;
  actionsBackground?: string;
  labelColor?: string;
  resetKey?: string;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    SwipeActionsView: { view: SwipeActionsView; props: NativeProps };
  }
}

const NativeSwipeActions = registerView("SwipeActionsView", () => new SwipeActionsView(), {
  ...viewPropsSetters,
  actions: (view, value) => {
    view.actions = value ?? [];
  },
  hasActions: (view, value) => {
    view.hasActions = value ?? false;
  },
  compact: (view, value) => {
    view.compact = value ?? false;
  },
  actionsBackground: (view, value) => {
    view.actionsBackground = value ?? "";
  },
  labelColor: (view, value) => {
    view.labelColor = value ?? "";
  },
  resetKey: (view, value) => {
    view.resetKey = value ?? "";
  },
});

/** A trailing swipe action; one with a `menu` opens it on tap and reports the chosen entry's id. */
export type SwipeActionSpec = {
  readonly id: string;
  readonly title: string;
  readonly accessibilityLabel: string;
  readonly systemImage: string;
  readonly tone: "primary" | "secondary" | "danger";
  /** Android defaults to left for the first action and right for the second. */
  readonly swipeRight?: boolean;
  readonly fullSwipe?: "dismiss" | "close" | "none";
  readonly menu?: { readonly title?: string; readonly items: ReadonlyArray<MenuEntry> };
};

const emptyMenu: ReturnType<typeof flattenMenu> = [];
const flattenedMenus = new WeakMap<ReadonlyArray<MenuEntry>, ReturnType<typeof flattenMenu>>();

function flattenedSwipeMenu(menu: SwipeActionSpec["menu"]) {
  if (menu === undefined) return emptyMenu;
  const cached = flattenedMenus.get(menu.items);
  if (cached !== undefined) return cached;
  const items = flattenMenu(menu.items);
  flattenedMenus.set(menu.items, items);
  return items;
}

function toneColors(theme: Theme, tone: SwipeActionSpec["tone"]) {
  // Android's color fills the whole swiped row, so its quieter tones are solid too.
  if (Platform.OS === "android" && tone !== "primary") {
    return { fill: tone === "danger" ? theme.danger : theme.muted, iconColor: theme.screen };
  }
  switch (tone) {
    case "primary":
      return { fill: theme.primary, iconColor: theme.primaryForeground };
    case "secondary":
      return { fill: theme.secondaryFill, iconColor: theme.secondaryFillForeground };
    case "danger":
      return { fill: theme.dangerBackground, iconColor: theme.danger };
  }
}

function toNativeActions(actions: ReadonlyArray<SwipeActionSpec>, theme: Theme): SwipeAction[] {
  return actions.map((action, index) => ({
    id: action.id,
    swipeRight: action.swipeRight ?? index === 1,
    title: action.title,
    accessibilityLabel: action.accessibilityLabel,
    systemImage: action.systemImage,
    ...toneColors(theme, action.tone),
    menu: flattenedSwipeMenu(action.menu),
    menuTitle: action.menu?.title ?? "",
    fullSwipe: action.fullSwipe ?? "dismiss",
  }));
}

/**
 * A native row swipe. iOS reveals `actions` as a trailing tray, like apps/mobile, and a full swipe
 * follows the first action's setting. Android runs the action assigned to the swipe direction.
 * `resetKey` snaps a recycled row closed.
 * An `onAction` that resolves false (the action failed) slides the row back.
 */
export function SwipeActions(
  props: Pick<SharedViewProps, "layout" | "style"> & {
    readonly actions:
      | ReadonlyArray<SwipeActionSpec>
      | ((includeMenus: boolean) => ReadonlyArray<SwipeActionSpec>);
    readonly hasActions?: boolean;
    readonly compact?: boolean;
    readonly resetKey: string;
    /** The row's background, drawn behind the actions. */
    readonly background: string;
    readonly onAction: (id: string) => void | Promise<boolean>;
    readonly children?: ReactNode;
  },
) {
  const theme = useTheme();
  const lazy = typeof props.actions === "function";
  const stateRef = useRef({ onAction: props.onAction, actions: props.actions, theme });
  useLayoutEffect(() => {
    stateRef.current = { onAction: props.onAction, actions: props.actions, theme };
  });
  const ref = useCallback(
    (view: SwipeActionsView | null) => {
      if (view === null) return;
      view.setOnAction((id) => {
        const result = stateRef.current.onAction(id);
        if (!(result instanceof Promise)) return;
        result.then(
          (succeeded) => {
            if (!succeeded) view.close();
          },
          () => view.close(),
        );
      });
      if (lazy) {
        view.setActionProvider((includeMenus) => {
          const { actions, theme: currentTheme } = stateRef.current;
          return toNativeActions(
            typeof actions === "function" ? actions(includeMenus) : actions,
            currentTheme,
          );
        });
      }
      return () => {
        if (lazy) view.setActionProvider(undefined);
        view.setOnAction(undefined);
      };
    },
    [lazy],
  );
  return (
    <NativeSwipeActions
      {...(props.layout === undefined ? {} : { layout: props.layout })}
      {...(props.style === undefined ? {} : { style: props.style })}
      {...(lazy
        ? { hasActions: props.hasActions ?? true }
        : { actions: toNativeActions(props.actions as ReadonlyArray<SwipeActionSpec>, theme) })}
      compact={props.compact ?? false}
      actionsBackground={props.background}
      labelColor={theme.muted}
      resetKey={props.resetKey}
      ref={ref}
    >
      {props.children}
    </NativeSwipeActions>
  );
}
