import { msg, useGT, useMessages } from "gt-react-native";
import { useActiveNewTask } from "../../../state/active-new-task";
import { Toolbar } from "../../../components/ui/Toolbar";
import {
  useFocusEffect,
  useIsFocused,
  useNavigation,
  useNavigationState,
} from "@react-navigation/native";
import { use, useCallback, useEffect, useRef } from "react";
import { isDuoDevice } from "../../../lib/device-type";
import { useDeviceType } from "../../../native/native-layout-metrics";
import { createNativeHeaderMenu } from "../../../components/ui/nativeHeaderMenu.ios";
import { useSettingsEnvironmentMenu } from "../../settings/components/SettingsEnvironmentFilterHeader";
import type { SearchBarCommands } from "react-native-screens";

import { NATIVE_LIQUID_GLASS_SUPPORTED } from "../../../native/native-glass";
import { NativeStackScreenOptions } from "../../../native/StackHeader";
import {
  NativePrimaryColumnContext,
  NativeWorkspaceTabActivityContext,
} from "../../../native/v5-workspace-context";
import { useHardwareKeyboardCommand } from "../../keyboard/hardwareKeyboardCommands";
import { useAdaptiveWorkspaceLayout, useWorkspacePaneState } from "../AdaptiveWorkspaceLayout";
import { useWorkspaceTabs } from "./WorkspaceTabsContext";
import { shouldRestoreNativeSearch } from "./workspace-tabs-state";
import { useFloatingWorkspaceTabs, useSidebarWorkspaceTabs } from "./useSystemWorkspaceTabBar";
import { WorkspaceTabToolbarButtons } from "./WorkspaceSectionToolbar";
import { useWorkspaceCompose } from "./useWorkspaceCompose";
import { useControlTheme } from "../../../components/ui/useControlTheme";
import { useWorkspaceConnectionState } from "../../../state/workspace";
import { useFleetUpdateIndicator } from "../../updates/fleetUpdateStore";
import { useThreadSearchHistory } from "../../home/useThreadSearchHistory";
import { useOpenPullRequestReference } from "../../pull-requests/useOpenPullRequestReference";

const SEARCH_LABELS = {
  threads: msg("Search threads"),
  pullRequests: msg("Search pull requests"),
  issues: msg("Search issues"),
  settings: msg("Search settings"),
} as const;

export function WorkspaceToolbar(props: {
  readonly onNewTask: () => void;
  readonly sidebar?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { colors } = useControlTheme();
  const connectionState = useWorkspaceConnectionState();
  const updateIndicator = useFleetUpdateIndicator();
  const workspace = useWorkspaceTabs()!;
  const activeNewTask = useActiveNewTask();
  const deviceType = useDeviceType();
  const sidebarTabs = useSidebarWorkspaceTabs();
  const floatingTabs = useFloatingWorkspaceTabs();
  const duoSearch = NATIVE_LIQUID_GLASS_SUPPORTED && isDuoDevice(deviceType);
  const bottomSearch = duoSearch && sidebarTabs !== "picker";
  const compose = useWorkspaceCompose();
  // The folded Duo has no tab dock, so compose sits in the list's bar.
  const nativeToolbarCompose =
    deviceType === "duo-folded" && compose !== null && activeNewTask === null;
  const tabActive = use(NativeWorkspaceTabActivityContext)?.active ?? true;
  const focused = useIsFocused();
  const { layout, togglePrimarySidebar } = useAdaptiveWorkspaceLayout();
  const { panes } = useWorkspacePaneState();
  const searchRef = useRef<SearchBarCommands>(null);
  const openPullRequestReference = useOpenPullRequestReference();
  const settingsMenu = useSettingsEnvironmentMenu();
  // The Settings list takes the selected tab's place, so search follows it.
  const selectedTab = workspace.settingsOpen ? "settings" : workspace.state.selectedTab;
  const tab = workspace.state.tabs[selectedTab];
  const searchLabel = m(
    SEARCH_LABELS[selectedTab === "usage" || selectedTab === "workflows" ? "threads" : selectedTab],
  );
  const { isTabActive: isListTabActive } = workspace;
  // A retained tab slot stays mounted while another is shown.
  const isTabActive = (tab: typeof selectedTab) =>
    tab === "settings" ? tabActive : isListTabActive(tab);
  const foldedSearch = deviceType === "duo-folded";
  const primaryColumn = use(NativePrimaryColumnContext);
  // UIKit hosts integrated search outside the sidebar's sliding content.
  // Mount it after native appearance so it cannot precede the pane's reveal.
  const searchVisible = foldedSearch
    ? tab.searchMode !== "resting"
    : deviceType !== "duo-unfolded" || primaryColumn?.presented !== false;
  const enterSearch = useCallback(() => {
    workspace.dispatch({
      type: "scroll",
      tab: selectedTab,
      offset: workspace.getScrollOffset(selectedTab),
    });
    workspace.dispatch({ type: "search", tab: selectedTab });
    if (props.sidebar && !panes.primarySidebarVisible) togglePrimarySidebar();
  }, [workspace, selectedTab, props.sidebar, panes.primarySidebarVisible, togglePrimarySidebar]);
  const searchHistory = useThreadSearchHistory(
    (query) => {
      enterSearch();
      workspace.dispatch({ type: "query", query, tab: "threads" });
      searchRef.current?.setText(query);
      searchRef.current?.focus();
    },
    () => {
      workspace.dispatch({ type: "query", query: "", tab: "threads" });
      searchRef.current?.setText("");
    },
  );
  const focusSearch = () => {
    if (!isTabActive(selectedTab)) return false;
    if (duoSearch || !NATIVE_LIQUID_GLASS_SUPPORTED) enterSearch();
    searchRef.current?.focus();
    return true;
  };
  const cancelSearch = () => {
    if (selectedTab === "threads") searchHistory.remember(tab.query);
    workspace.cancelSearch(selectedTab);
  };
  const searchFocused = () =>
    tab.searchMode === "resting"
      ? enterSearch()
      : workspace.dispatch({ type: "search", tab: selectedTab });
  useHardwareKeyboardCommand("focusSearch", focusSearch);
  // Home draws the Settings list under the `Settings` route, which holds navigation focus.
  const settingsListOnTop = useNavigationState(
    (state) => state.routes[state.index]?.name === "Settings",
  );
  // The sidebar remains visible while its detail owns navigation focus.
  const searchHostVisible = focused || settingsListOnTop || primaryColumn?.presented === true;
  const restoreSearch = () => {
    // A search cancelled while its screen was covered leaves its text in the native field.
    if (tab.searchMode === "resting") searchRef.current?.setText("");
    if (
      searchHostVisible &&
      searchVisible &&
      isTabActive(selectedTab) &&
      shouldRestoreNativeSearch(tab, duoSearch)
    ) {
      searchRef.current?.setText(tab.query);
      // Integrated search collapses to its button when its screen reappears,
      // which would hide the query that still filters the list.
      if (NATIVE_LIQUID_GLASS_SUPPORTED) {
        searchRef.current?.setActive(true);
        if (tab.searchMode === "active") searchRef.current?.focus();
      }
    }
  };
  useFocusEffect(
    useCallback(() => {
      const frame = requestAnimationFrame(restoreSearch);
      return () => cancelAnimationFrame(frame);
    }, [restoreSearch]),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- schedules a frame to restore the native search bar's text and focus when its tab becomes active
  useEffect(() => {
    if (!tabActive) return;
    const frame = requestAnimationFrame(restoreSearch);
    return () => cancelAnimationFrame(frame);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Moving the search bar to the bottom toolbar restores its focus and query.
  }, [restoreSearch, tabActive, bottomSearch]);
  const bottomCompose =
    deviceType === "duo-unfolded" && bottomSearch && searchVisible && compose !== null;
  const composeButton = (
    <Toolbar.Button
      identifier="workspace-compose"
      accessibilityLabel={compose?.label}
      icon="square.and.pencil"
      onPress={compose?.onPress}
      separateBackground
    />
  );
  const headerComposeButton =
    compose !== null &&
    !isDuoDevice(deviceType) &&
    !(deviceType === "pad" && layout.usesSplitView) &&
    sidebarTabs !== "picker" &&
    !floatingTabs ? (
      <Toolbar.Button
        accessibilityLabel={compose.label}
        icon="square.and.pencil"
        onPress={compose.onPress}
      />
    ) : null;
  const searchButton = foldedSearch ? (
    <Toolbar.Button
      identifier="workspace-search"
      accessibilityLabel={searchVisible ? gt`Close search` : searchLabel}
      icon={searchVisible ? "xmark" : "magnifyingglass"}
      onPress={searchVisible ? () => searchRef.current?.cancelSearch() : focusSearch}
      separateBackground
    />
  ) : null;
  return (
    <>
      <NativeStackScreenOptions
        optionsVersion={[selectedTab, tab.searchMode]}
        listeners={{ transitionEnd: restoreSearch }}
        options={{
          // Without Liquid Glass, Settings keeps its search field out instead of a search button,
          // which would take the header's trailing items from the scope filter.
          headerSearchBarOptions:
            (NATIVE_LIQUID_GLASS_SUPPORTED ||
              tab.searchMode !== "resting" ||
              workspace.settingsOpen) &&
            searchVisible
              ? {
                  ref: searchRef,
                  autoFocus: tab.searchMode === "active",
                  autoCapitalize: "none",
                  hideNavigationBar: false,
                  hideWhenScrolling: false,
                  obscureBackground: false,
                  placement: NATIVE_LIQUID_GLASS_SUPPORTED
                    ? bottomSearch
                      ? "integrated"
                      : "integratedButton"
                    : "stacked",
                  allowToolbarIntegration:
                    NATIVE_LIQUID_GLASS_SUPPORTED &&
                    deviceType !== "phone" &&
                    sidebarTabs !== "picker",
                  placeholder: searchLabel,
                  cancelButtonHidden: foldedSearch,
                  onFocus: searchFocused,
                  onBlur: () => workspace.dispatch({ type: "expand", tab: selectedTab }),
                  onSearchButtonPress: () => {
                    if (selectedTab === "threads") searchHistory.remember(tab.query);
                    if (selectedTab === "pullRequests" && openPullRequestReference(tab.query)) {
                      workspace.dispatch({ type: "query", query: "", tab: selectedTab });
                      searchRef.current?.setText("");
                    }
                    searchRef.current?.blur();
                  },
                  onChangeText: ({ nativeEvent }) => {
                    workspace.dispatch({
                      type: "query",
                      query: nativeEvent.text,
                      tab: selectedTab,
                    });
                  },
                  onCancelButtonPress: cancelSearch,
                }
              : undefined,
        }}
      />
      {/* UIKit lays trailing items out from the edge inward. */}
      {workspace.settingsOpen ? (
        <Toolbar placement="right">
          {searchButton}
          {nativeToolbarCompose && foldedSearch ? <Toolbar.Spacer width={8} /> : null}
          {createNativeHeaderMenu(settingsMenu)}
          {nativeToolbarCompose ? composeButton : null}
          {headerComposeButton}
        </Toolbar>
      ) : (
        <Toolbar placement="right">
          {searchButton}
          {nativeToolbarCompose && foldedSearch ? <Toolbar.Spacer width={8} /> : null}
          {selectedTab === "threads" && connectionState.hasConnections ? (
            <Toolbar.Button
              identifier="workspace-fleet-update"
              accessibilityLabel={
                updateIndicator === "running"
                  ? gt`Updating fleet`
                  : updateIndicator === "failed"
                    ? gt`Fleet update failed`
                    : gt`Update fleet`
              }
              icon="arrow.up.circle"
              tintColor={
                updateIndicator === "running"
                  ? colors["--color-primary-text"]
                  : updateIndicator === "failed"
                    ? colors["--color-danger-foreground"]
                    : undefined
              }
              onPress={() => navigation.navigate("FleetUpdate")}
            />
          ) : null}
          {selectedTab === "threads" && searchHistory.menu
            ? createNativeHeaderMenu(searchHistory.menu)
            : null}
          {nativeToolbarCompose ? composeButton : null}
          {headerComposeButton}
          {NATIVE_LIQUID_GLASS_SUPPORTED ? null : (
            <Toolbar.Button
              accessibilityLabel={searchLabel}
              icon="magnifyingglass"
              onPress={focusSearch}
            />
          )}
        </Toolbar>
      )}
      <Toolbar placement="bottom">
        {sidebarTabs === "toolbar" ? <WorkspaceTabToolbarButtons /> : null}
        {bottomSearch && searchVisible ? <Toolbar.SearchBarSlot /> : null}
        {bottomCompose ? <Toolbar.Spacer width={0} /> : null}
        {bottomCompose ? composeButton : null}
      </Toolbar>
    </>
  );
}
