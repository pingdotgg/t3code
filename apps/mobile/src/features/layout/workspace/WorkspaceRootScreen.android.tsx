import { useGT } from "gt-react-native";
import { AndroidHomeFabLayout } from "../../home/AndroidHomeFab";
import { useAndroidFloatingTabs } from "../../settings/appearance/AppearancePreferencesProvider";
import { WorkspaceNoTabs } from "./WorkspaceNoTabs";
import { useEnabledNavigationTabs } from "./navigation-tabs";
import { NAVIGATION_TAB_ORDER } from "./navigation-tab-order";
import { WorkspaceExtraTab } from "./WorkspaceExtraTab";
import { useMemo, useState, type ReactNode } from "react";
import { View } from "react-native";
import { SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";
import { NativeStackScreenOptions } from "../../../native/StackHeader";
import { AppBar } from "../../../components/ui/AppBar";
import { WorkspaceEmptyDetail } from "../WorkspaceEmptyDetail";
import { ScreenContent } from "../../../components/ui/ScreenContent";
import { useAndroidControlSizing } from "../../../components/ui/useAndroidControlSizing";
import { HomeRouteScreen } from "../../home/HomeRouteScreen";
import { PullRequestsScreen } from "../../pull-requests/PullRequestsScreen";
import { ListSearchToolbar } from "./ListSearchToolbar.android";
import { IssuesScreen } from "../../issues/IssuesScreen";
import { useAdaptiveWorkspaceLayout } from "../AdaptiveWorkspaceLayout";
import { WorkspaceSettledContentWidthContext } from "../workspace-content-width";
import { AndroidWorkspaceNavigation, FloatingWorkspaceTabs } from "./AndroidWorkspaceNavigation";
import { FLOATING_TABS } from "./floating-workspace-tabs";
import {
  WorkspaceTabsContext,
  useWorkspaceTabControls,
  useWorkspaceTabsSelector,
} from "./WorkspaceTabsContext";
import { WorkspaceTabPane, WorkspaceTabPanes } from "./WorkspaceTabPanes";
import { WorkspaceSettingsPane } from "./WorkspaceSettingsPane.android";
import { useAndroidWorkspaceRoot } from "./AndroidWorkspaceTabsProvider";
import { WorkspaceAppBarScope } from "../../../components/ui/WorkspaceAppBar.android";
import { usePaneRole } from "../../../components/ui/Pane";
import { AndroidWorkspaceSidebar } from "./AndroidWorkspaceSidebar.android";
import { workspaceUsesColumns, type WorkspaceTab } from "./workspace-tabs-state";
import { useSelectWorkspaceTab } from "./useSelectWorkspaceTab";
import { useHardwareBack } from "../../../lib/backHandler";

const TABS: readonly WorkspaceTab[] = NAVIGATION_TAB_ORDER;

export function WorkspaceRootScreen() {
  return usePaneRole() === "sidebar" ? <AndroidWorkspaceSidebar /> : <WorkspaceRoot />;
}

function WorkspaceRoot() {
  const gt = useGT();
  const floatingTabsEnabled = useAndroidFloatingTabs();
  const { layout, startNewTask, workspacePageWidth } = useAdaptiveWorkspaceLayout();
  const controls = useWorkspaceTabControls()!;
  const tab = useWorkspaceTabsSelector((state) => state.selectedTab)!;
  const searchResting = useWorkspaceTabsSelector(
    (state) => state.tabs[state.selectedTab].searchMode === "resting",
  );
  const enabled = useEnabledNavigationTabs();
  const { top, right, bottom: safeBottom, left } = useSafeAreaInsets();
  // Panes over the bottom navigation ignore the bottom inset; following it would rebuild every
  // pane's context and re-render the hidden tabs.
  const bottom = layout.usesSplitView || floatingTabsEnabled ? safeBottom : 0;
  const { fabClearance, fabSize } = useAndroidControlSizing();
  const root = useAndroidWorkspaceRoot();
  // Without columns, Settings is a pane over the tab panes and their shared bar, so leaving it
  // keeps its list mounted. With columns it stays a route beside the sidebar.
  const settingsShown = !layout.usesSplitView && root?.settingsRoute !== undefined;
  const [settingsVisited, setSettingsVisited] = useState(settingsShown);
  if (settingsShown && !settingsVisited) setSettingsVisited(true);
  const paneInsets = useMemo(() => ({ top, right, bottom, left }), [top, right, bottom, left]);
  // Keep context references stable across tab switches so hidden panes do not re-render.
  const paneContext = useMemo(() => {
    const bottomClearance = layout.usesSplitView
      ? controls.bottomClearance
      : floatingTabsEnabled
        ? bottom + FLOATING_TABS.bottom + FLOATING_TABS.edge + fabSize
        : fabClearance + 16;
    return { ...controls, bottomClearance };
  }, [controls, layout.usesSplitView, floatingTabsEnabled, bottom, fabClearance, fabSize]);
  const selectTab = useSelectWorkspaceTab();
  // Tabs are panes of Home, not routes, so Back has nothing to pop and would leave the app.
  // An open search keeps Back for itself.
  useHardwareBack(
    tab !== "threads" && enabled.includes("threads") && searchResting === true,
    () => {
      selectTab("threads");
      return true;
    },
  );

  const renderPane = (tab: WorkspaceTab) =>
    tab === "threads" ? (
      <HomeRouteScreen />
    ) : tab === "usage" || tab === "workflows" ? (
      <WorkspacePageFrame width={workspacePageWidth ?? null}>
        <WorkspaceExtraTab tab={tab} />
      </WorkspacePageFrame>
    ) : layout.usesSplitView ? (
      <>
        <NativeStackScreenOptions options={{ headerShown: false }} />
        <AppBar
          embedded
          title={
            tab === "issues"
              ? gt({ context: "screen title, list of issues" })`Issues`
              : gt`Pull requests`
          }
        />
        <WorkspaceEmptyDetail tab={tab} />
      </>
    ) : tab === "issues" ? (
      <IssuesScreen
        renderFrame={(filters, list) => (
          <>
            <ListSearchToolbar tab="issues" filters={filters} />
            <ScreenContent>{list}</ScreenContent>
          </>
        )}
      />
    ) : (
      <PullRequestsScreen
        renderFrame={(filters, list) => (
          <>
            <ListSearchToolbar tab="pullRequests" filters={filters} />
            <ScreenContent>{list}</ScreenContent>
          </>
        )}
      />
    );

  // Declared apart from the JSX below, which the compiler rebuilds whenever the selection changes,
  // so every pane keeps getting the same function and a hidden one keeps its element.
  const renderTab = (paneTab: WorkspaceTab) => (
    <WorkspaceTabsContext value={paneContext}>
      <AndroidHomeFabLayout
        disabled={layout.usesSplitView}
        reserveSafeAreaBottom={!workspaceUsesColumns(paneTab)}
        onStartNewTask={startNewTask}
      >
        {renderPane(paneTab)}
      </AndroidHomeFabLayout>
    </WorkspaceTabsContext>
  );

  // Plain values, so the hidden pane keeps its element while other tabs change the root stack.
  const rootKey = root?.key;
  const settingsListOnTop = root?.settingsPage === null;
  const renderSettings = () =>
    rootKey === undefined ? null : (
      <SafeAreaInsetsContext value={paneInsets}>
        <AndroidHomeFabLayout reserveSafeAreaBottom onStartNewTask={startNewTask}>
          <WorkspaceSettingsPane stateKey={rootKey} listOnTop={settingsListOnTop} />
        </AndroidHomeFabLayout>
      </SafeAreaInsetsContext>
    );

  return (
    <View className={layout.usesSplitView ? "flex-1 bg-screen" : "flex-1 bg-header"}>
      {!layout.usesSplitView ? <NativeStackScreenOptions options={{ headerShown: false }} /> : null}
      <View className="flex-1">
        {enabled.length === 0 ? (
          <SafeAreaInsetsContext value={paneInsets}>
            {layout.usesSplitView ? <View className="flex-1 bg-screen" /> : <WorkspaceNoTabs />}
          </SafeAreaInsetsContext>
        ) : (
          <WorkspaceAppBarScope enabled={!layout.usesSplitView}>
            <SafeAreaInsetsContext value={paneInsets}>
              <WorkspaceTabPanes
                tabs={TABS}
                selected={settingsShown ? null : tab}
                home="threads"
                renderTab={renderTab}
              />
            </SafeAreaInsetsContext>
          </WorkspaceAppBarScope>
        )}
        {settingsVisited && !layout.usesSplitView ? (
          <WorkspaceTabPane
            tab="settings"
            active={settingsShown}
            staysLive={false}
            renderTab={renderSettings}
          />
        ) : null}
      </View>
      {layout.usesSplitView ? null : floatingTabsEnabled ? (
        <FloatingWorkspaceTabs fillWidth onNewThread={startNewTask} />
      ) : (
        <AndroidWorkspaceNavigation onNewThread={startNewTask} />
      )}
    </View>
  );
}

// Hidden, the page sits in the narrower pane beside the list; laying it out at the width it opens
// at keeps measured bars and breakpoints from catching up a frame after it appears.
function WorkspacePageFrame(props: {
  readonly width: number | null;
  readonly children: ReactNode;
}) {
  if (props.width === null) return props.children;
  return (
    <WorkspaceSettledContentWidthContext value={props.width}>
      <View style={{ flex: 1, width: props.width }}>{props.children}</View>
    </WorkspaceSettledContentWidthContext>
  );
}
