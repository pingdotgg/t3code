import { NAVIGATION_TAB_LABELS, selectedNavigationTab } from "./navigation-tab-order";
import { requireNativeView } from "expo";
import { msg, useGT, useMessages } from "gt-react-native";
import { CommonActions, useNavigation } from "@react-navigation/native";
import {
  Keyboard,
  processColor,
  useWindowDimensions,
  View,
  type NativeSyntheticEvent,
  type ViewProps,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useAndroidControlSizing } from "../../../components/ui/useAndroidControlSizing";
import { useToolbarLayout } from "../../../components/ui/useToolbarLayout";
import { rootNavigationRef } from "../../../lib/rootNavigation";
import { useUiTranslation } from "../../../lib/useUiTranslation";
import { useWorkspaceConnectionState } from "../../../state/workspace";
import { androidWorkspaceNavigationColors } from "./workspace-navigation-colors";
import {
  androidWorkspaceNavigationTabs,
  androidWorkspaceSelectedTab,
  androidWorkspaceTabNavigationState,
  type AndroidWorkspaceNavigationTab,
} from "./android-workspace-tabs";
import { useAppearancePreferences } from "../../settings/appearance/AppearancePreferencesProvider";
import { useSoftKeyboardShowing } from "../../keyboard/useSoftKeyboardShowing";
import { useAdaptiveWorkspaceLayout } from "../adaptive-workspace-context";
import { useAndroidWorkspaceRoot } from "./AndroidWorkspaceTabsProvider";
import { useNavigationTabOrder, useHiddenNavigationTabs } from "./navigation-tabs";
import { useActiveBotIcon, useActiveBotName, useActiveBotPendingCount } from "../../../state/bot";
import { useWorkspaceTabs } from "./WorkspaceTabsContext";
import {
  FLOATING_TABS,
  floatingTabsBarWidth,
  floatingTabsMetrics,
  floatingTabsPositionStyle,
} from "./floating-workspace-tabs";

// Matches RAIL_WIDTH in the native rail.
export const ANDROID_WORKSPACE_RAIL_WIDTH = 72;

interface NativeNavigationProps extends ViewProps {
  readonly rail: boolean;
  readonly floating: boolean;
  readonly tabs: readonly string[];
  readonly labels: Readonly<Record<string, string>>;
  readonly tabTitles: Readonly<Record<string, string>>;
  readonly expandedTabTitles: Readonly<Record<string, string>>;
  readonly newThreadTitle: string;
  readonly selectedTab: AndroidWorkspaceNavigationTab | "";
  readonly dark: boolean;
  readonly textScale: number;
  readonly newEnabled: boolean;
  readonly botIcon?: string;
  readonly safeAreaTop: number;
  readonly safeAreaBottom: number;
  readonly headerHeight: number;
  readonly containerColor: number;
  readonly selectedColor: number;
  readonly indicatorColor: number;
  readonly unselectedColor: number;
  readonly actionColor: number;
  readonly actionContentColor: number;
  readonly onTabSelected: (
    event: NativeSyntheticEvent<{ readonly tab: AndroidWorkspaceNavigationTab }>,
  ) => void;
  readonly onNewThread: () => void;
  readonly onOverlayChange: (event: NativeSyntheticEvent<{ readonly overlay: boolean }>) => void;
}

const TAB_TITLES = {
  ...NAVIGATION_TAB_LABELS,
  requirements: msg({
    context: "compact Android navigation tab for the requirements board",
  })`Board`,
  settings: msg`Settings`,
};

const NativeNavigation = requireNativeView<NativeNavigationProps>("T3WorkspaceNavigation");

function nativeColor(value: string) {
  const color = processColor(value);
  return typeof color === "number" ? color : 0;
}

export function AndroidWorkspaceNavigation(props: {
  readonly onNewThread: () => void;
  readonly rail?: boolean;
  readonly floating?: boolean;
  readonly fillWidth?: boolean;
  readonly paneWidth?: number;
  readonly sidebar?: boolean;
  readonly onSelect?: () => void;
  /** The rail needs the whole workspace while it widens over the list. */
  readonly onOverlayChange?: (overlay: boolean) => void;
}) {
  const t = useUiTranslation();
  const workspace = useWorkspaceTabs()!;
  const gt = useGT();
  const m = useMessages();
  const order = useNavigationTabOrder();
  const hidden = useHiddenNavigationTabs();
  const botName = useActiveBotName();
  const botIcon = useActiveBotIcon();
  const botPendingCount = useActiveBotPendingCount();
  // Android's native navigation view has no badge prop; keep the count in the Bot tab label and
  // accessibility description until the native view supports one.
  const botTabTitle =
    botPendingCount > 0 ? gt`${{ name: botName }} · ${{ count: botPendingCount }}` : botName;
  const root = useAndroidWorkspaceRoot();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const toolbar = useToolbarLayout();
  const connectionState = useWorkspaceConnectionState();
  const keyboardVisible = useSoftKeyboardShowing();
  const { layout } = useAdaptiveWorkspaceLayout();
  const { themeAppearance, themeVariables: colors } = useAppearancePreferences();
  const { scale, fabSize } = useAndroidControlSizing();
  const window = useWindowDimensions();
  const rail = Boolean(props.rail);
  const floating = !rail && Boolean(props.floating);
  const tabs = androidWorkspaceNavigationTabs(order, hidden, rail, floating);
  const { containerColor, indicatorColor, selectedColor, unselectedColor } =
    androidWorkspaceNavigationColors(colors, rail, floating);
  const rootNavigationState = rootNavigationRef.getRootState();
  const rootTopRouteName = rootNavigationState?.routes[rootNavigationState.index]?.name;
  // The Bot page is a full-screen route, so the rail highlights it while it is on top.
  const selectedTab = androidWorkspaceSelectedTab(
    tabs,
    rail && rootTopRouteName === "Bot"
      ? "bot"
      : selectedNavigationTab(
          order,
          workspace.state.selectedTab,
          root?.settingsOpen ?? false,
          hidden,
          rail || !floating ? 5 : 4,
        ),
  );
  const showsCompose =
    !(root?.settingsOpen ?? false) &&
    workspace.state.selectedTab === "threads" &&
    connectionState.hasConnections;
  // FloatingWorkspaceTabs clears both safe-area edges when centered over the full window.
  const rightInset = floating && !showsCompose && props.paneWidth === undefined ? insets.right : 0;
  const barWidth = floatingTabsBarWidth(props.paneWidth ?? window.width, insets.left, rightInset);
  const metrics = floatingTabsMetrics(tabs.length, scale, fabSize, barWidth, props.fillWidth);
  if (!rail && keyboardVisible) return null;

  return (
    <View
      pointerEvents={floating ? "box-none" : undefined}
      style={
        // The rail draws its own surface and pads the system bars; while open it spans the
        // workspace, so the rest of it must stay transparent.
        rail
          ? { flex: 1 }
          : floating
            ? floatingTabsPositionStyle({
                leftInset: insets.left,
                rightInset: props.sidebar ? 0 : insets.right,
                bottomInset: insets.bottom,
                showsCompose,
              })
            : { backgroundColor: containerColor, paddingBottom: insets.bottom }
      }
    >
      <NativeNavigation
        rail={rail}
        floating={floating}
        tabs={tabs}
        labels={{
          closeRail: t("Close navigation rail"),
          collapseRail: t("Collapse navigation rail"),
          expandRail: t("Expand navigation rail"),
        }}
        tabTitles={Object.fromEntries(
          tabs.map((tab) => [tab, tab === "bot" ? botTabTitle : m(TAB_TITLES[tab])]),
        )}
        expandedTabTitles={{
          bot: botTabTitle,
          requirements: m(NAVIGATION_TAB_LABELS.requirements),
          pullRequests: gt`Pull requests`,
        }}
        newThreadTitle={gt`New thread`}
        selectedTab={selectedTab}
        dark={themeAppearance === "dark"}
        textScale={scale}
        newEnabled={connectionState.hasConnections}
        botIcon={botIcon}
        safeAreaTop={toolbar.paddingTop}
        safeAreaBottom={insets.bottom}
        headerHeight={toolbar.height}
        containerColor={nativeColor(containerColor)}
        selectedColor={nativeColor(selectedColor)}
        indicatorColor={nativeColor(indicatorColor)}
        unselectedColor={nativeColor(unselectedColor)}
        actionColor={nativeColor(colors["--color-primary"])}
        actionContentColor={nativeColor(colors["--color-primary-foreground"])}
        onTabSelected={(event) => {
          Keyboard.dismiss();
          const tab = event.nativeEvent.tab;
          // Bot is a full-screen route over the list, so Home keeps its list tab for Back.
          if (tab !== "settings" && tab !== "bot") workspace.dispatch({ type: "select", tab });
          // Reset the root stack even when a nested settings navigator has focus.
          // The provider renders inside the root stack's layout, so the container's root state is
          // that stack's current state.
          const rootState = rootNavigationRef.getRootState();
          // Between list tabs over Home alone the reset changes nothing, but its new state object
          // still re-renders every screen that reads focus.
          const alreadyHome =
            tab !== "settings" &&
            tab !== "bot" &&
            rootState?.routes.length === 1 &&
            rootState.routes[0]?.name === "Home";
          if (root && rootState && !alreadyHome) {
            navigation.dispatch({
              ...CommonActions.reset(
                androidWorkspaceTabNavigationState(rootState, tab, layout.usesSplitView),
              ),
              target: root.key,
            });
          }
          props.onSelect?.();
        }}
        onNewThread={() => {
          Keyboard.dismiss();
          props.onNewThread();
        }}
        onOverlayChange={(event) => props.onOverlayChange?.(event.nativeEvent.overlay)}
        style={
          rail
            ? { flex: 1 }
            : floating
              ? {
                  width: metrics.pill + 2 * FLOATING_TABS.shadow,
                  height: metrics.height + 2 * FLOATING_TABS.shadow,
                }
              : { height: 80 * Math.max(1, scale) }
        }
      />
    </View>
  );
}

export function FloatingWorkspaceTabs(props: {
  readonly fillWidth?: boolean;
  readonly onNewThread: () => void;
  readonly paneWidth?: number;
  readonly sidebar?: boolean;
  readonly onSelect?: () => void;
}) {
  return <AndroidWorkspaceNavigation {...props} floating />;
}
