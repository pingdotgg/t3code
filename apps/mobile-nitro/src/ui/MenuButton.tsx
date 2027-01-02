import { MenuButton, type NavigationFilter } from "app-t3uikit";
import { useCallback, useLayoutEffect, useRef } from "react";
import { registerView, type SharedViewProps, viewPropsSetters } from "nitro-ui-renderer";

import { Icon } from "./Icon.tsx";
import { useTheme } from "./theme.ts";

const OVERLAY_LAYOUT = { position: "absolute" as const, top: 0, left: 0, right: 0, bottom: 0 };

interface NativeProps extends SharedViewProps {
  items?: ReadonlyArray<NavigationFilter>;
  accessibilityTitle?: string;
  opensOnLongPress?: boolean;
  disabled?: boolean;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    MenuButton: { view: MenuButton; props: NativeProps };
  }
}

const NativeMenuButton = registerView("MenuButton", () => new MenuButton(), {
  ...viewPropsSetters,
  items: (view, value) => {
    view.items = value ? [...value] : [];
  },
  accessibilityTitle: (view, value) => {
    view.accessibilityTitle = value ?? "";
  },
  opensOnLongPress: (view, value) => {
    view.opensOnLongPress = value ?? false;
  },
  disabled: (view, value) => {
    view.disabled = value ?? false;
  },
});

export type MenuItem = NavigationFilter;

/**
 * A native menu over its parent's frame: lay it last inside a view drawn in JS. It opens on tap,
 * or with `onPress` set, on long press while a tap calls `onPress`. An `items` function runs only
 * when the menu opens, for menus a list repeats on every row.
 */
export function MenuOverlay(props: {
  readonly items: ReadonlyArray<MenuItem> | (() => ReadonlyArray<MenuItem>);
  readonly onSelect: (id: string) => void;
  readonly onPress?: () => void;
  readonly accessibilityTitle?: string;
}) {
  const { items, onSelect, onPress } = props;
  const lazy = typeof items === "function";
  const handlers = useRef({ items, onSelect, onPress });
  useLayoutEffect(() => {
    handlers.current = { items, onSelect, onPress };
  });
  const ref = useCallback(
    (view: MenuButton | null) => {
      if (view === null) return;
      view.setOnSelect((id) => handlers.current.onSelect(id));
      view.setOnPress(() => handlers.current.onPress?.());
      if (lazy) {
        view.setItemProvider(() => {
          const current = handlers.current.items;
          return [...(typeof current === "function" ? current() : current)];
        });
      }
      return () => {
        if (lazy) view.setItemProvider(undefined);
        view.setOnSelect(undefined);
        view.setOnPress(undefined);
      };
    },
    [lazy],
  );
  return (
    <NativeMenuButton
      {...(lazy ? {} : { items })}
      accessibilityTitle={props.accessibilityTitle ?? ""}
      opensOnLongPress={onPress !== undefined}
      layout={OVERLAY_LAYOUT}
      ref={ref}
    />
  );
}

/** In place of a locked row's menu or press: VoiceOver and TalkBack read it as a disabled button. */
export function DisabledButtonOverlay(props: { readonly accessibilityTitle: string }) {
  return (
    <NativeMenuButton
      disabled
      accessibilityTitle={props.accessibilityTitle}
      layout={OVERLAY_LAYOUT}
    />
  );
}

/** Marks a row that opens a menu. A page or sheet has `chevron.right`, a fold `chevron.down`. */
export function MenuChevron() {
  return <Icon name="chevron.up.chevron.down" size={12} color={useTheme().chevron} />;
}
