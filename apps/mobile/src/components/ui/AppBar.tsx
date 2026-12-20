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
import { use, useId, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { View } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import { CompactThreadTools } from "./CompactThreadTools";
import { createNativeHeaderMenu } from "./nativeHeaderMenu.ios";
import { ScreenHeaderButton } from "./ScreenHeaderButton";
import { NativeStackScreenOptions, useScreenOptionsWriter } from "../../native/StackHeader";
import { useNativeWorkspaceColumnsSupported } from "../../native/NativeWorkspaceColumns";
import { useDeviceType, useNativeLayoutMetrics } from "../../native/native-layout-metrics";
import { verticalBarLayout } from "../../lib/reserved-regions";
import { useWorkspaceTabBarCount } from "../../features/layout/workspace/navigation-tabs";
import { isDuoDevice } from "../../lib/device-type";
import { useAdaptiveWorkspaceLayout } from "../../features/layout/AdaptiveWorkspaceLayout";
import { useSidebarToggle } from "../../features/layout/useSidebarToggle";
import { InspectorCloseContext } from "../../features/layout/inspector-bar-store";
import {
  createNativeMailSearchToolbarItem,
  NATIVE_MAIL_SEARCH_TOOLBAR_SUPPORTED,
} from "../../features/layout/native-mail-search-toolbar";
import { useAppearancePreferences } from "../../features/settings/appearance/AppearancePreferencesProvider";
import type { AppBarMenuItem, AppBarProps, AppBarTool } from "./AppBar.types";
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

export function AppBar(props: AppBarProps) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const usesNativeWorkspaceColumns = useNativeWorkspaceColumnsSupported();
  const deviceType = useDeviceType();
  const nativeMetrics = useNativeLayoutMetrics();
  const workspaceTabs = useWorkspaceTabBarCount();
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
  // The Duo's vertical bar never overflows: items that don't fit slide under the workspace tabs,
  // and a Live Activity pushes them down further. Tools that don't fit share one menu there.
  const duoBar =
    usesNativeWorkspaceColumns && isDuoDevice(deviceType) && props.onClose === undefined;
  const nativeBack =
    splitBack === null && !listBeside && !props.guardBack && navigation?.canGoBack() === true;
  const leadingButtons = [nativeBack || rootBack, splitBack, sidebarToggle].filter(Boolean).length;
  const keyboard = useKeyboardState((state) => state.isVisible);
  const bar = duoBar ? verticalBarLayout(nativeMetrics, leadingButtons, workspaceTabs) : null;
  const vertical = bar && props.verticalTools;
  const tools = vertical ?? [...(props.actions ?? []), ...trailingMenus];
  const compact =
    vertical && !keyboard && !layout.usesSplitView && tools.length >= 3 ? bar?.compact : null;
  const capacity = compact ? 3 : duoBar ? Math.max(1, bar?.slots ?? 1) : tools.length;
  const eligible = vertical ? tools.filter((tool) => !tool.overflowOnly) : tools;
  const keep = tools.length > capacity || eligible.length < tools.length ? capacity - 1 : capacity;
  const visible = eligible.slice(0, keep);
  const overflow = tools
    .filter((tool) => !visible.includes(tool))
    .map((tool): AppBarMenuItem =>
      "items" in tool
        ? { id: tool.title, title: tool.title, icon: iosIcon(tool.icon), items: tool.items }
        : {
            id: tool.accessibilityLabel,
            title: tool.accessibilityLabel,
            icon: iosIcon(tool.icon),
            subtitle: tool.subtitle,
            disabled: tool.disabled || tool.loading,
            selected: tool.selected,
            destructive: tool.destructive,
            onPress: tool.onPress,
          },
    );
  const buttons: AppBarTool[] = overflow.length
    ? [...visible, { title: gt`More actions`, icon: "ellipsis", items: overflow }]
    : visible;
  // UIKit consumes trailing items from the bottom of the vertical bar up.
  const nativeButtons = vertical ? [...buttons].reverse() : buttons;
  // Where the mail toolbar isn't used, the Duo keeps search at the bottom of the pane like its
  // workspace lists; elsewhere inline search is a button in the bar.
  const duoBottomSearch =
    search !== undefined &&
    !compactSearch &&
    NATIVE_MAIL_SEARCH_TOOLBAR_SUPPORTED &&
    isDuoDevice(deviceType);
  if (props.embedded || props.sheet) return null;
  const { title, subtitle } =
    props.titleMenu?.items.length && !(duoBar && tools.length > 1)
      ? iosThreadMenuTitle(
          props.title,
          props.subtitle ?? "",
          props.titleMenu.paneWidth,
          buttons.length,
        )
      : props;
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
      {compact && buttons.length === 3 ? (
        <CompactThreadTools tools={buttons} placement={compact} />
      ) : nativeButtons.length || props.trailing || props.confirm || closeInspector ? (
        <Toolbar placement="right">
          {nativeButtons.map((tool) => {
            if ("items" in tool) return createNativeHeaderMenu(tool);
            const { loading, ...action } = tool;
            return loading ? (
              <Toolbar.Custom key={action.accessibilityLabel}>
                <View
                  accessibilityLabel={action.accessibilityLabel}
                  className="size-9 items-center justify-center"
                >
                  <AppActivityIndicator color={action.tintColor} />
                </View>
              </Toolbar.Custom>
            ) : (
              <ScreenHeaderButton
                key={action.accessibilityLabel}
                {...action}
                icon={iosIcon(action.icon)}
                separateBackground={action.separateBackground ?? true}
              />
            );
          })}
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
              tintColor={colors["--color-prominent-action"]}
              accessibilityLabel={props.confirm.label}
              disabled={props.confirm.disabled}
              onPress={props.confirm.onPress}
            />
          ) : null}
          {closeInspector ? (
            <ScreenHeaderButton
              accessibilityLabel={gt`Close inspector`}
              icon="xmark"
              onPress={closeInspector}
              separateBackground
            />
          ) : null}
        </Toolbar>
      ) : null}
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
