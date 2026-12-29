import { useGT } from "gt-react-native";
import { WorkspaceNoTabs } from "./WorkspaceNoTabs";
import { useEnabledNavigationTabs } from "./navigation-tabs";
import { NAVIGATION_TAB_ORDER, isPageTab } from "./navigation-tab-order";
import { WorkspaceExtraTab } from "./WorkspaceExtraTab";
import { type ReactNode } from "react";
import { View } from "react-native";
import { NativeStackScreenOptions } from "../../../native/StackHeader";
import { AppBar } from "../../../components/ui/AppBar";
import { WorkspaceEmptyDetail } from "../WorkspaceEmptyDetail";
import { ScreenContent } from "../../../components/ui/ScreenContent";
import { HomeRouteScreen } from "../../home/HomeRouteScreen";
import { PullRequestsScreen } from "../../pull-requests/PullRequestsScreen";
import { ListSearchToolbar } from "./ListSearchToolbar.android";
import { IssuesScreen } from "../../issues/IssuesScreen";
import { useAdaptiveWorkspaceLayout } from "../AdaptiveWorkspaceLayout";
import { WorkspaceSettledContentWidthContext } from "../workspace-content-width";
import { useWorkspaceTabsSelector } from "./WorkspaceTabsContext";
import { PLACES_TITLE, PlacesButtonContext, usePlacesButton } from "./PlacesButton";
import { WorkspaceTabPanes } from "./WorkspaceTabPanes";
import { usePaneRole } from "../../../components/ui/Pane";
import { AndroidWorkspaceSidebar } from "./AndroidWorkspaceSidebar.android";
import { type WorkspaceTab } from "./workspace-tabs-state";
import { useSelectWorkspaceTab } from "./useSelectWorkspaceTab";
import { useHardwareBack } from "../../../lib/backHandler";

const TABS: readonly WorkspaceTab[] = NAVIGATION_TAB_ORDER;

export function WorkspaceRootScreen() {
  return usePaneRole() === "sidebar" ? <AndroidWorkspaceSidebar /> : <WorkspaceRoot />;
}

function WorkspaceRoot() {
  const gt = useGT();
  const { layout, workspacePageWidth } = useAdaptiveWorkspaceLayout();
  const leading = usePlacesButton();
  const selected = useWorkspaceTabsSelector((state) => state.selectedTab)!;
  const searchResting = useWorkspaceTabsSelector(
    (state) => state.tabs[state.selectedTab].searchMode === "resting",
  );
  const enabled = useEnabledNavigationTabs();
  const selectTab = useSelectWorkspaceTab();
  // Tabs are panes of Home, not routes, so Back has nothing to pop and would leave the app.
  // An open search keeps Back for itself.
  useHardwareBack(
    selected !== "threads" && enabled.includes("threads") && searchResting === true,
    () => {
      selectTab("threads");
      return true;
    },
  );

  const renderPane = (tab: WorkspaceTab) =>
    tab === "threads" ? (
      <HomeRouteScreen />
    ) : isPageTab(tab) ? (
      <WorkspacePageFrame width={workspacePageWidth ?? null}>
        {!layout.usesSplitView && (tab === "messaging" || tab === "bots") ? (
          <AppBar
            embedded
            leading={leading}
            title={tab === "messaging" ? gt`Ping` : gt`Bots`}
          />
        ) : null}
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

  return (
    <View className="flex-1 bg-screen">
      {!layout.usesSplitView ? <NativeStackScreenOptions options={{ headerShown: false }} /> : null}
      {enabled.length === 0 ? (
        layout.usesSplitView ? null : (
          <>
            <AppBar embedded title={PLACES_TITLE} leading={leading} />
            <WorkspaceNoTabs />
          </>
        )
      ) : (
        <WorkspaceTabPanes
          tabs={TABS}
          selected={selected}
          renderTab={(tab) => (
            // Every pane keeps the button: a pane that gained it after mounting did not redraw its bar.
            <PlacesButtonContext value={leading}>{renderPane(tab)}</PlacesButtonContext>
          )}
        />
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
