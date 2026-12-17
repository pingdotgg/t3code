import { useGT, useLocale, useMessages } from "gt-react-native";
import { iosThreadMenuTitle } from "@t3tools/client-runtime/mobile-thread-title";

import { Toolbar } from "./Toolbar";
import { AppActivityIndicator } from "./AppActivityIndicator";
import type {
  HeaderBarButtonMailSearchToolbarItem,
  SearchBarCommands,
  StackHeaderMenuIOS,
} from "react-native-screens";
import { NavigationContext, NavigationRouteContext } from "@react-navigation/native";
import { use, useId, useLayoutEffect, useRef, useSyncExternalStore, type ReactNode } from "react";
import { View } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import { createNativeHeaderMenu } from "./nativeHeaderMenu.ios";
import { ScreenHeaderButton } from "./ScreenHeaderButton";
import { NativeStackScreenOptions, useScreenOptionsWriter } from "../../native/StackHeader";
import { useNativeWorkspaceColumnsSupported } from "../../native/NativeWorkspaceColumns";
import { useDeviceType, useNativeLayoutMetrics } from "../../native/native-layout-metrics";
import { isDuoDevice, type DeviceType } from "../../lib/device-type";
import { useAdaptiveWorkspaceLayout } from "../../features/layout/AdaptiveWorkspaceLayout";
import { useSidebarToggle } from "../../features/layout/useSidebarToggle";
import { InspectorCloseContext } from "../../features/layout/inspector-bar-store";
import {
  createNativeMailSearchToolbarItem,
  NATIVE_MAIL_SEARCH_TOOLBAR_SUPPORTED,
} from "../../features/layout/native-mail-search-toolbar";
import { useAppearancePreferences } from "../../features/settings/appearance/AppearancePreferencesProvider";
import type {
  AppBarAction,
  AppBarConfirm,
  AppBarMenu,
  AppBarMenuItem,
  AppBarProps,
} from "./AppBar.types";
import type { AppSymbolName } from "./AppSymbol";
import { useNativeMailSearchToolbar } from "../../native/use-native-mail-search-toolbar";
import { useControlTheme } from "./useControlTheme";

export const listSearchMode = "inline";

function iosIcon(icon: AppSymbolName) {
  return typeof icon === "string" ? icon : icon.ios;
}

function titleMenu(items: ReadonlyArray<AppBarMenuItem>, id: string): StackHeaderMenuIOS {
  return {
    id,
    type: "menu",
    children: items.map((item) => {
      const childId = `${id}:${item.id}`;
      const icon = item.icon ? { type: "sfSymbol" as const, name: item.icon } : undefined;
      return "items" in item
        ? { ...titleMenu(item.items, childId), title: item.title, icon }
        : { ...item, id: childId, type: "menuItem", itemType: "action", icon };
    }),
  };
}

type MailMenu = NonNullable<HeaderBarButtonMailSearchToolbarItem["filterMenu"]>;
function mailMenuItems(items: ReadonlyArray<AppBarMenuItem>): MailMenu["items"] {
  return items.map((item) =>
    "items" in item
      ? { type: "submenu", title: item.title ?? "", items: mailMenuItems(item.items) }
      : {
          type: "action",
          title: item.title,
          state: item.selected ? "on" : "off",
          disabled: item.disabled,
          onPress: item.onPress,
        },
  );
}

function actionToMenuItem(action: AppBarAction): AppBarMenuItem {
  return {
    id: action.id ?? action.accessibilityLabel,
    title: action.title ?? action.accessibilityLabel,
    icon: iosIcon(action.icon),
    subtitle: action.subtitle,
    disabled: action.disabled || action.loading,
    selected: action.selected,
    destructive: action.destructive,
    onPress: action.onPress,
  };
}

function menuToMenuItem(menu: AppBarMenu): AppBarMenuItem {
  return {
    id: menu.title,
    title: menu.title,
    icon: iosIcon(menu.icon),
    items: menu.items,
  };
}

function renderHeaderAction(action: AppBarAction) {
  const key = action.id ?? action.accessibilityLabel;
  if (action.loading) {
    return (
      <Toolbar.Custom key={key}>
        <View
          accessibilityLabel={action.accessibilityLabel}
          className="size-9 items-center justify-center"
        >
          <AppActivityIndicator color={action.tintColor} />
        </View>
      </Toolbar.Custom>
    );
  }
  return (
    <ScreenHeaderButton
      key={key}
      accessibilityLabel={action.accessibilityLabel}
      disabled={action.disabled}
      selected={action.selected}
      tintColor={action.tintColor}
      onPress={action.onPress}
      icon={iosIcon(action.icon)}
      separateBackground={action.separateBackground ?? true}
    />
  );
}

interface TrailingToolbarProps {
  readonly pinnedActions: ReadonlyArray<AppBarAction>;
  readonly pinnedMenus: ReadonlyArray<AppBarMenu>;
  readonly collapsibleActions: ReadonlyArray<AppBarAction>;
  readonly collapsibleMenus: ReadonlyArray<AppBarMenu>;
  readonly verticalRail: boolean;
  readonly groupTrailing: boolean;
  readonly foldPinnedIntoMore: boolean;
  readonly moreActionsTitle: string;
  readonly trailing?: ReactNode;
  readonly confirm?: AppBarConfirm;
  readonly confirmTintColor?: string;
  readonly closeInspector: (() => void) | null;
  readonly closeInspectorLabel: string;
}

function TrailingToolbar(props: TrailingToolbarProps) {
  const visiblePinnedActions =
    props.groupTrailing && props.foldPinnedIntoMore ? [] : props.pinnedActions;
  const visiblePinnedMenus =
    props.groupTrailing && props.foldPinnedIntoMore ? [] : props.pinnedMenus;
  const visibleCollapsibleActions = props.groupTrailing ? [] : props.collapsibleActions;
  const visibleCollapsibleMenus: ReadonlyArray<AppBarMenu> = props.groupTrailing
    ? [
        {
          title: props.moreActionsTitle,
          icon: "ellipsis",
          items: [
            ...(props.foldPinnedIntoMore ? props.pinnedActions.map(actionToMenuItem) : []),
            ...(props.foldPinnedIntoMore ? props.pinnedMenus.map(menuToMenuItem) : []),
            ...props.collapsibleActions.map(actionToMenuItem),
            ...props.collapsibleMenus.map(menuToMenuItem),
          ],
        },
      ]
    : props.collapsibleMenus;

  if (
    !visiblePinnedActions.length &&
    !visiblePinnedMenus.length &&
    !visibleCollapsibleActions.length &&
    !visibleCollapsibleMenus.length &&
    !props.trailing &&
    !props.confirm &&
    !props.closeInspector
  ) {
    return null;
  }

  const pinnedNodes = (
    <>
      {visiblePinnedActions.map(renderHeaderAction)}
      {visiblePinnedMenus.map(createNativeHeaderMenu)}
    </>
  );
  const collapsibleNodes = (
    <>
      {visibleCollapsibleActions.map(renderHeaderAction)}
      {visibleCollapsibleMenus.map(createNativeHeaderMenu)}
    </>
  );

  // UIKit lays rightBarButtonItems out from the trailing edge inward: index 0 is bottom on the
  // Duo vertical rail (directly below More actions) and rightmost on horizontal bars (where higher
  // indices sit left of / before workspace tools).
  return (
    <Toolbar placement="right">
      {props.verticalRail ? pinnedNodes : collapsibleNodes}
      {props.verticalRail ? collapsibleNodes : pinnedNodes}
      {props.trailing}
      {props.confirm?.loading ? (
        <Toolbar.Custom>
          <View
            className="size-11 items-center justify-center"
            accessible
            accessibilityLabel={props.confirm.label}
            accessibilityState={{ busy: true }}
          >
            <AppActivityIndicator colorClassName="accent-prominent-action" />
          </View>
        </Toolbar.Custom>
      ) : props.confirm ? (
        <Toolbar.Button
          icon="checkmark"
          variant="prominent"
          visibilityPriority="high"
          tintColor={props.confirmTintColor}
          accessibilityLabel={props.confirm.label}
          disabled={props.confirm.disabled}
          onPress={props.confirm.onPress}
        />
      ) : null}
      {props.closeInspector ? (
        <ScreenHeaderButton
          accessibilityLabel={props.closeInspectorLabel}
          icon="xmark"
          onPress={props.closeInspector}
          separateBackground
        />
      ) : null}
    </Toolbar>
  );
}

function ShortRailKeyboardTrailingToolbar(
  props: Omit<TrailingToolbarProps, "groupTrailing" | "foldPinnedIntoMore">,
) {
  const keyboardVisible = useKeyboardState((state) => state.isVisible);
  const collapsibleCount = props.collapsibleActions.length + props.collapsibleMenus.length;
  const pinnedCount = props.pinnedActions.length + props.pinnedMenus.length;
  const groupTrailing = (keyboardVisible ? pinnedCount + collapsibleCount : collapsibleCount) > 1;
  return (
    <TrailingToolbar
      {...props}
      groupTrailing={groupTrailing}
      foldPinnedIntoMore={keyboardVisible}
    />
  );
}

function DuoFoldableTrailingToolbar(
  props: Omit<TrailingToolbarProps, "groupTrailing" | "foldPinnedIntoMore"> & {
    readonly deviceType: DeviceType;
  },
) {
  const nativeMetrics = useNativeLayoutMetrics();
  const shortRail =
    props.deviceType === "duo-folded" ||
    !(nativeMetrics !== null && nativeMetrics.height > nativeMetrics.width);
  if (shortRail) {
    return <ShortRailKeyboardTrailingToolbar {...props} />;
  }
  const collapsibleCount = props.collapsibleActions.length + props.collapsibleMenus.length;
  return (
    <TrailingToolbar {...props} groupTrailing={collapsibleCount > 1} foldPinnedIntoMore={false} />
  );
}

export function AppBar(props: AppBarProps) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const usesNativeWorkspaceColumns = useNativeWorkspaceColumnsSupported();
  const deviceType = useDeviceType();
  const headerId = useId();
  const { layout } = useAdaptiveWorkspaceLayout();
  const sidebarToggle = useSidebarToggle();
  const closeInspector = use(InspectorCloseContext);
  const setOptions = useScreenOptionsWriter();
  const ownsInspectorBar = closeInspector !== null && !props.embedded && !props.sheet;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- an inspector pane that stops drawing its bar must not leave it in the out-of-tree inspector bar
  useLayoutEffect(() => {
    if (!ownsInspectorBar || !setOptions) return;
    setOptions({ headerShown: true });
    return () => setOptions({ headerShown: false });
  }, [ownsInspectorBar, setOptions]);
  const splitBackPress = props.backInSplitView?.onPress ?? props.onBack;
  const splitBack =
    layout.usesSplitView && props.backInSplitView && splitBackPress
      ? { ...props.backInSplitView, onPress: splitBackPress }
      : null;
  const navigation = use(NavigationContext);
  const route = use(NavigationRouteContext);
  // A thread opened from another thread sits on it, not beside the list, so it keeps Back.
  const threadBelow = useSyncExternalStore(
    (onChange) => navigation?.addListener("state", onChange) ?? (() => {}),
    () => {
      const routes = navigation?.getState()?.routes;
      const index = routes?.findIndex((candidate) => candidate.key === route?.key) ?? -1;
      return route?.name === "Thread" && index > 0 && routes?.[index - 1]?.name === "Thread";
    },
  );
  const listBeside = layout.usesSplitView && props.onBackToList !== undefined && !threadBelow;
  const rootBack =
    ownsInspectorBar && props.onBack
      ? props.onBack
      : !layout.usesSplitView && props.onBackToList && navigation?.canGoBack() === false
        ? props.onBackToList
        : props.guardBack && props.onBack
          ? props.onBack
          : null;
  const { themeVariables } = useAppearancePreferences();
  const { colors } = useControlTheme();
  const usesNativeMailSearchToolbar = useNativeMailSearchToolbar();
  const { search, menus } = props;
  const menu = menus?.[0];
  const searchBarRef = useRef<SearchBarCommands>(null);
  const nativeSearchText = useRef(search?.value ?? "");
  const searchValue = search?.value;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the native search bar keeps its own text; a value the caller changes (a reset) has to be pushed into it
  useLayoutEffect(() => {
    if (searchValue === undefined || searchValue === nativeSearchText.current) return;
    nativeSearchText.current = searchValue;
    searchBarRef.current?.setText(searchValue);
  }, [searchValue]);
  const reportSearchText = (text: string) => {
    nativeSearchText.current = text;
    search?.onChangeText(text);
  };
  const compactSearch =
    search !== undefined &&
    (search.compactToolbar ?? !layout.usesSplitView) &&
    usesNativeMailSearchToolbar;
  const trailingMenus = compactSearch ? (menus?.slice(1) ?? []) : (menus ?? []);
  const pinnedActions: AppBarAction[] = [];
  const collapsibleActions: AppBarAction[] = [];
  for (const action of props.actions ?? []) {
    if (action.pinOutsideDuoMore === true) pinnedActions.push(action);
    else collapsibleActions.push(action);
  }
  const pinnedMenus: AppBarMenu[] = [];
  const collapsibleMenus: AppBarMenu[] = [];
  for (const trailingMenu of trailingMenus) {
    if (trailingMenu.pinOutsideDuoMore === true) pinnedMenus.push(trailingMenu);
    else collapsibleMenus.push(trailingMenu);
  }
  // The Duo's vertical bar never overflows: items that don't fit slide under the workspace tabs,
  // and a Live Activity pushes them down further. More than one collapsible tool shares one menu
  // there, while pinned items sit below More actions (folding in only while the keyboard is open
  // on short Duo rails).
  const isDuoRail =
    usesNativeWorkspaceColumns &&
    isDuoDevice(deviceType) &&
    props.onClose === undefined &&
    !ownsInspectorBar;
  const groupTrailing = isDuoRail && collapsibleActions.length + collapsibleMenus.length > 1;
  const trailingCount =
    pinnedActions.length + pinnedMenus.length + collapsibleActions.length + collapsibleMenus.length;
  // Where the mail toolbar isn't used, the Duo keeps search at the bottom of the pane like its
  // workspace lists; elsewhere inline search is a button in the bar.
  const duoBottomSearch =
    search !== undefined &&
    !compactSearch &&
    NATIVE_MAIL_SEARCH_TOOLBAR_SUPPORTED &&
    isDuoDevice(deviceType);
  if (props.embedded || props.sheet) return null;
  const { title, subtitle } =
    props.titleMenu?.items.length && !groupTrailing
      ? iosThreadMenuTitle(
          props.title,
          props.subtitle ?? "",
          props.titleMenu.paneWidth,
          trailingCount,
        )
      : props;
  const sharedTrailingProps: Omit<TrailingToolbarProps, "groupTrailing" | "foldPinnedIntoMore"> = {
    pinnedActions,
    pinnedMenus,
    collapsibleActions,
    collapsibleMenus,
    verticalRail: isDuoRail,
    moreActionsTitle: gt`More actions`,
    trailing: props.trailing,
    confirm: props.confirm,
    confirmTintColor: colors["--color-prominent-action"],
    closeInspector,
    closeInspectorLabel: gt`Close inspector`,
  };
  const hasPinnedControls = pinnedActions.length > 0 || pinnedMenus.length > 0;
  return (
    <>
      <NativeStackScreenOptions
        optionsVersion={[props.optionsVersion, compactSearch ? menu : undefined, locale]}
        options={{
          // The Duo needs its bar to dismiss the keyboard, and iPad may place search there.
          headerShown: !(props.hideBarWithBottomSearch && compactSearch && deviceType === "phone"),
          headerBackVisible:
            props.onClose === undefined &&
            splitBack === null &&
            !listBeside &&
            !(props.guardBack && props.onBack),
          // Header options merge, so a guard that ends must turn swipe-back on again.
          ...(props.guardBack !== undefined ? { gestureEnabled: !props.guardBack } : undefined),
          title,
          headerTitleMenu: props.titleMenu?.items.length
            ? titleMenu(props.titleMenu.items, headerId)
            : undefined,
          unstable_headerSubtitle: subtitle || undefined,
          // Always set, so a header that drops the accent goes back to the system style.
          headerSubtitleStyle: props.subtitleAccent
            ? { color: colors["--color-primary-text"], fontSize: 13 }
            : undefined,
          ...(props.matchSearchSurface
            ? { contentStyle: { backgroundColor: themeVariables["--color-sheet-solid"] } }
            : undefined),
          ...(search
            ? {
                unstable_headerToolbarItems: compactSearch
                  ? () => [
                      createNativeMailSearchToolbarItem(
                        {
                          showsSearchDismissButton: true,
                          placeholder: search.compactPlaceholder ?? search.placeholder,
                          onSearchTextChange: search.onChangeText,
                          searchTextChangeId: `${headerId}-search-text`,
                          ...(menu
                            ? {
                                filterButtonId: `${headerId}-filter`,
                                filterSystemImageName: iosIcon(menu.icon),
                                filterMenu: { title: menu.title, items: mailMenuItems(menu.items) },
                              }
                            : undefined),
                        },
                        m,
                      ),
                    ]
                  : () => [],
                headerSearchBarOptions: compactSearch
                  ? undefined
                  : {
                      allowToolbarIntegration: true,
                      ...(duoBottomSearch
                        ? { placement: "integrated" as const }
                        : NATIVE_MAIL_SEARCH_TOOLBAR_SUPPORTED && search.mode === "inline"
                          ? { placement: "integratedButton" as const }
                          : undefined),
                      autoCapitalize: "none",
                      hideNavigationBar: false,
                      ...(search.mode === "inline" || duoBottomSearch
                        ? { obscureBackground: false }
                        : undefined),
                      placeholder: search.placeholder,
                      ref: searchBarRef,
                      onChangeText: (event) => reportSearchText(event.nativeEvent.text),
                      onCancelButtonPress: () => reportSearchText(""),
                      onSearchButtonPress: search.onSubmit,
                    },
              }
            : undefined),
        }}
      />
      {props.onClose ? (
        <Toolbar placement="left">
          <Toolbar.Button
            icon="xmark"
            accessibilityLabel={props.closeAccessibilityLabel ?? gt`Close`}
            onPress={props.onClose}
          />
        </Toolbar>
      ) : rootBack || splitBack || sidebarToggle ? (
        <Toolbar placement="left">
          {rootBack ? (
            <ScreenHeaderButton
              accessibilityLabel={gt`Back`}
              icon="chevron.left"
              onPress={rootBack}
              separateBackground
            />
          ) : null}
          {splitBack ? <ScreenHeaderButton {...splitBack} /> : null}
          {sidebarToggle ? (
            <ScreenHeaderButton
              axisBehavior={usesNativeWorkspaceColumns ? "horizontalOnly" : undefined}
              accessibilityLabel={sidebarToggle.accessibilityLabel}
              icon={sidebarToggle.icon}
              onPress={sidebarToggle.onPress}
              separateBackground={splitBack ? splitBack.separateBackground : true}
            />
          ) : null}
        </Toolbar>
      ) : null}
      {isDuoRail && hasPinnedControls && trailingCount > 1 ? (
        <DuoFoldableTrailingToolbar deviceType={deviceType} {...sharedTrailingProps} />
      ) : (
        <TrailingToolbar
          {...sharedTrailingProps}
          groupTrailing={groupTrailing}
          foldPinnedIntoMore={false}
        />
      )}
      {duoBottomSearch ? (
        <Toolbar placement="bottom">
          <Toolbar.SearchBarSlot />
        </Toolbar>
      ) : null}
    </>
  );
}

export type {
  AppBarAction,
  AppBarConfirm,
  AppBarMenu,
  AppBarMenuItem,
  AppBarProps,
  AppBarSearch,
} from "./AppBar.types";
