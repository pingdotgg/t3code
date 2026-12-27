import { MenuView } from "@react-native-menu/menu";
import {
  cloneElement,
  isValidElement,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactElement,
} from "react";
import type { ColorValue, PressableProps } from "react-native";
import { withUniwind } from "uniwind";
import { useAppearancePreferences } from "../../features/settings/appearance/AppearancePreferencesProvider";
import { withMenuActionIconColors } from "../../lib/menu-action-colors";
import { perfProbe } from "../../features/development/perf-probe-hooks";
import type { MenuProps } from "./Menu.types";

const ThemedMenuView = withUniwind(
  function NativeMenuView({
    iconColor,
    destructiveIconColor,
    ...props
  }: ComponentProps<typeof MenuView> & {
    readonly iconColor?: ColorValue;
    readonly destructiveIconColor?: ColorValue;
  }) {
    const actions = useMemo(
      () =>
        withMenuActionIconColors(props.actions, {
          icon: iconColor,
          destructiveIcon: destructiveIconColor,
        }),
      [props.actions, iconColor, destructiveIconColor],
    );
    return <MenuView {...props} actions={actions} />;
  },
  {
    iconColor: { fromClassName: "iconColorClassName", styleProperty: "accentColor" },
    destructiveIconColor: {
      fromClassName: "destructiveIconColorClassName",
      styleProperty: "accentColor",
    },
  },
);

export function Menu(props: MenuProps) {
  const { themeAppearance } = useAppearancePreferences();
  const isDarkMode = themeAppearance === "dark";
  const menuPress = useRef({ isPreparing: false, isOpen: false, suppressPress: false });
  const pendingPress = useRef<(() => void) | null>(null);

  const [generation, setGeneration] = useState(0);
  const { resetKey } = props;
  const openedFor = useRef(resetKey);
  const dismissStaleMenu = () => {
    if (!menuPress.current.isOpen || openedFor.current === resetKey) return;
    menuPress.current = { isPreparing: false, isOpen: false, suppressPress: true };
    setGeneration((current) => current + 1);
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- UIKit keeps an open menu up when a recycled row changes item; remounting the native view dismisses it
  useLayoutEffect(dismissStaleMenu, [resetKey]);

  const { className: _className, resetKey: _resetKey, ...menuProps } = props;
  let children = menuProps.children;
  if (props.shouldOpenOnLongPress && isValidElement(children)) {
    const child = children as ReactElement<Pick<PressableProps, "onTouchStart" | "onPress">>;
    /* oxlint-disable react/refs -- Cloning the trigger installs event callbacks; the refs are accessed when those callbacks run. */
    children = cloneElement(child, {
      onTouchStart: (event) => {
        // onPressIn can repeat within one gesture when a finger leaves and re-enters the row.
        menuPress.current.isPreparing = false;
        menuPress.current.suppressPress = menuPress.current.isOpen;
        pendingPress.current = null;
        child.props.onTouchStart?.(event);
      },
      onPress: (event) => {
        // Accessibility clicks lack touch identifiers and must ignore previous touch cancellation.
        const isTouch = typeof event.nativeEvent.identifier === "number";
        if (isTouch ? menuPress.current.suppressPress : menuPress.current.isOpen) {
          return;
        }
        if (isTouch && menuPress.current.isPreparing) {
          // A release can precede native display; let UIKit's display/cancel callback decide its outcome.
          event.persist();
          pendingPress.current = () => child.props.onPress?.(event);
          return;
        }
        child.props.onPress?.(event);
      },
    });
    /* oxlint-enable react/refs */
    menuProps.onMenuInteractionStart = () => {
      menuPress.current.isPreparing = true;
      openedFor.current = resetKey;
      props.onMenuInteractionStart?.();
    };
    menuProps.onOpenMenu = () => {
      menuPress.current.isPreparing = false;
      menuPress.current.isOpen = true;
      menuPress.current.suppressPress = true;
      pendingPress.current = null;
      dismissStaleMenu();
      props.onOpenMenu?.();
    };
    menuProps.onCloseMenu = () => {
      menuPress.current.isPreparing = false;
      menuPress.current.isOpen = false;
      // Keep cancellation through finger-up even if the menu dismisses first.
      const press = pendingPress.current;
      pendingPress.current = null;
      props.onCloseMenu?.();
      if (!menuPress.current.suppressPress) {
        press?.();
      }
    };
  } else if (resetKey !== undefined) {
    menuProps.onMenuInteractionStart = () => {
      openedFor.current = resetKey;
      props.onMenuInteractionStart?.();
    };
    menuProps.onOpenMenu = () => {
      menuPress.current.isOpen = true;
      dismissStaleMenu();
      props.onOpenMenu?.();
    };
    menuProps.onCloseMenu = () => {
      menuPress.current.isOpen = false;
      props.onCloseMenu?.();
    };
  }
  const { onPressAction } = props;
  const probe = perfProbe;
  if (probe && onPressAction)
    menuProps.onPressAction = (event) => {
      probe.menuAction();
      onPressAction(event);
    };
  return (
    <ThemedMenuView
      key={generation}
      {...menuProps}
      iconColorClassName="accent-icon"
      destructiveIconColorClassName="accent-danger-foreground"
      themeVariant={isDarkMode ? "dark" : "light"}
    >
      {children}
    </ThemedMenuView>
  );
}
