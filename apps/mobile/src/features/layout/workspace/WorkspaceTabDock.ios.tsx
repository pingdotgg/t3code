import { useMessages } from "gt-react-native";
import { useUiTranslation } from "../../../lib/useUiTranslation";
import { selectedNavigationTab, visibleNavigationTabs } from "./navigation-tab-order";
import { requireNativeView } from "expo";
import { View, useWindowDimensions, type NativeSyntheticEvent, type ViewProps } from "react-native";
import { useControlTheme } from "../../../components/ui/useControlTheme";
import { nativeSidebarColumnWidth } from "../../../lib/layout";
import { NATIVE_LIQUID_GLASS_SUPPORTED } from "../../../native/native-glass";
import { useDeviceType } from "../../../native/native-layout-metrics";
import { workspaceTabDockHorizontalInsets } from "./floating-workspace-tabs";
import {
  WORKSPACE_TAB_LABELS,
  useNavigationTabOrder,
  useHiddenNavigationTabs,
} from "./navigation-tabs";
import { useActiveBotIcon, useActiveBotName } from "../../../state/bot";
import { botNativeIosSfSymbol } from "../../bot/bot.logic";
import { useWorkspaceTabs } from "./WorkspaceTabsContext";
import { useSelectWorkspaceTab } from "./useSelectWorkspaceTab";
import { useFloatingWorkspaceTabs, useSidebarWorkspaceTabs } from "./useSystemWorkspaceTabBar";
import { useWorkspaceCompose } from "./useWorkspaceCompose";
import { useAdaptiveWorkspaceLayout } from "../adaptive-workspace-context";
import { workspaceBottomNavigationColors } from "./workspace-navigation-colors";

const NativeSidebarTabBar = requireNativeView<
  ViewProps & {
    tabs: readonly string[];
    labels: Readonly<Record<string, string>>;
    botSymbol?: string;
    selectedTab: string;
    selectedColor: string;
    unselectedColor: string;
    barColor: string;
    appearance: string;
    showsCompose: boolean;
    composeLabel: string;
    compact?: boolean;
    onSelectionChange: (event: NativeSyntheticEvent<{ tab: string }>) => void;
    onCompose: () => void;
  }
>("T3NativeControls", "SidebarTabBar");

/**
 * The workspace tab bar wherever it's drawn. A sidebar column hosts it so it slides with the
 * column; over a page the window hosts it at the column's width, so both draw the same bar.
 */
export function WorkspaceTabDock(props: { readonly placement: "column" | "window" }) {
  const t = useUiTranslation();
  const resolve = useMessages();
  const workspace = useWorkspaceTabs()!;
  const { layout } = useAdaptiveWorkspaceLayout();
  const deviceType = useDeviceType();
  const { width: windowWidth } = useWindowDimensions();
  const order = useNavigationTabOrder();
  const hidden = useHiddenNavigationTabs();
  const botName = useActiveBotName();
  const botIcon = useActiveBotIcon();
  const botSymbol = botNativeIosSfSymbol(botIcon);
  const tabs = [...visibleNavigationTabs(order, hidden), "settings" as const];
  const selectTab = useSelectWorkspaceTab();
  const { colors, colorScheme } = useControlTheme();
  const barColors = workspaceBottomNavigationColors(colors);
  const compose = useWorkspaceCompose();
  // Floating tabs carry compose beside them, and center in its place when compose is absent.
  const compact = useFloatingWorkspaceTabs();
  // A split view keeps compose in its sidebar, beside the tabs, and never in the detail column.
  const sidebarPicker = useSidebarWorkspaceTabs() === "picker";
  const sidebarCompose = sidebarPicker || (deviceType === "pad" && layout.usesSplitView);
  const onCompose = compact || sidebarCompose ? compose?.onPress : undefined;
  const horizontalInsets = workspaceTabDockHorizontalInsets({
    compact,
    sidebarCompose,
    showsCompose: onCompose !== undefined,
    liquidGlass: NATIVE_LIQUID_GLASS_SUPPORTED,
  });
  const width =
    props.placement === "column"
      ? undefined
      : deviceType === "pad" && compact
        ? Math.min(280, windowWidth)
        : layout.usesSplitView
          ? nativeSidebarColumnWidth(layout)
          : windowWidth;
  // UIKit loses accessible names when updating nil-titled items in place.
  const tabBarKey = `${tabs.join(":")}:${botName}:${botSymbol}`;
  return (
    <View
      pointerEvents="box-none"
      style={{
        position: "absolute",
        left: 0,
        bottom: 0,
        height: 128,
        ...(width === undefined ? { right: 0 } : { width }),
      }}
    >
      <NativeSidebarTabBar
        key={tabBarKey}
        tabs={tabs}
        labels={{
          threads: resolve(WORKSPACE_TAB_LABELS.threads),
          bot: botName,
          requirements: resolve(WORKSPACE_TAB_LABELS.requirements),
          pullRequests: resolve(WORKSPACE_TAB_LABELS.pullRequests),
          issues: t("Issues"),
          usage: resolve(WORKSPACE_TAB_LABELS.usage),
          settings: t("Settings"),
          newThread: t("New chat"),
        }}
        botSymbol={botSymbol}
        selectedTab={selectedNavigationTab(
          order,
          workspace.state.selectedTab,
          workspace.settingsOpen,
          hidden,
        )}
        selectedColor={barColors.selectedColor}
        unselectedColor={barColors.unselectedColor}
        barColor={barColors.containerColor}
        appearance={colorScheme}
        showsCompose={onCompose !== undefined}
        composeLabel={compose?.label ?? ""}
        compact={compact}
        onCompose={() => onCompose?.()}
        onSelectionChange={({ nativeEvent }) => {
          const tab = tabs.find((candidate) => candidate === nativeEvent.tab);
          if (tab) selectTab(tab);
        }}
        // Keep the host stable while UIKit updates the bars' intrinsic size and safe area together.
        style={{
          position: "absolute",
          bottom: 0,
          left: horizontalInsets.left,
          maxWidth: layout.variant === "medium" && !sidebarCompose ? 280 : undefined,
          right: horizontalInsets.right,
          height: 128,
        }}
      />
    </View>
  );
}
