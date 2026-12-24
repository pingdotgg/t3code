import { MenuButton, type NavigationFilter } from "app-t3uikit";
import { Platform } from "nitro-ui-core";
import { useCallback, useLayoutEffect, useRef } from "react";
import { registerView, type SharedViewProps, viewPropsSetters } from "nitro-ui-renderer";

const OVERLAY_LAYOUT = { position: "absolute" as const, top: 0, left: 0, right: 0, bottom: 0 };

interface NativeProps extends SharedViewProps {
  items?: ReadonlyArray<NavigationFilter>;
  accessibilityTitle?: string;
  opensOnLongPress?: boolean;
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
});

export type MenuItem = NavigationFilter;

/**
 * A native menu over its parent's frame: lay it last inside a view drawn in JS. It opens on tap,
 * or with `onPress` set, on long press while a tap calls `onPress`. A hardware keyboard's Enter on
 * the focused button calls `onEnter` when set; without it, Android presses and iOS does nothing.
 */
export function MenuOverlay(props: {
  readonly items: ReadonlyArray<MenuItem>;
  readonly onSelect: (id: string) => void;
  readonly onPress?: () => void;
  readonly onEnter?: (() => void) | undefined;
  readonly accessibilityTitle?: string;
}) {
  const { onSelect, onPress, onEnter } = props;
  const handlers = useRef({ onSelect, onPress, onEnter });
  useLayoutEffect(() => {
    handlers.current = { onSelect, onPress, onEnter };
  });
  const ref = useCallback((view: MenuButton | null) => {
    if (view === null) return;
    view.setOnSelect((id) => handlers.current.onSelect(id));
    view.setOnPress((fromEnter) => {
      const { onPress, onEnter } = handlers.current;
      if (fromEnter && onEnter) onEnter();
      else if (!fromEnter || Platform.OS === "android") onPress?.();
    });
    return () => {
      view.setOnSelect(undefined);
      view.setOnPress(undefined);
    };
  }, []);
  return (
    <NativeMenuButton
      items={props.items}
      accessibilityTitle={props.accessibilityTitle ?? ""}
      opensOnLongPress={props.onPress !== undefined}
      layout={OVERLAY_LAYOUT}
      ref={ref}
    />
  );
}
