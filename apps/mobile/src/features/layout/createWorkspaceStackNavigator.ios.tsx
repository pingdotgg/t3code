import { useGT } from "gt-react-native";
import {
  createNavigatorFactory,
  NavigationContext,
  NavigationRouteContext,
  StackRouter,
  useNavigationBuilder,
  type NavigatorTypeBagBase,
  type ParamListBase,
  type StackActionHelpers,
  type StackNavigationState,
  type StackRouterOptions,
  type StaticConfig,
  type TypedNavigator,
} from "@react-navigation/native";
import {
  NativeStackView,
  type NativeStackNavigationEventMap,
  type NativeStackNavigationOptions,
  type NativeStackNavigatorProps,
  type NativeStackTypeBag,
} from "@react-navigation/native-stack";
import {
  Fragment,
  startTransition,
  use,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { withKnownPullRequestSummary } from "../../state/use-thread-pr";
import {
  currentWorkspaceSelections,
  workspaceSelectionCheck,
} from "./workspace/workspace-selection-store";
import { workspaceTabColumns, workspaceTabPage } from "./workspace/workspace-tab-navigation";
import { Platform, StyleSheet, View } from "react-native";
import { Split, Stack, type SplitHostCommands } from "react-native-screens";
import { SafeAreaView } from "react-native-safe-area-context";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { INSPECTOR_MIN_MAIN_WIDTH, nativeSidebarColumnWidth } from "../../lib/layout";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { WorkspaceTabsProvider, useWorkspaceTabs } from "./workspace/WorkspaceTabsContext";
import { WorkspaceNativeTabs } from "./workspace/WorkspaceNativeTabs.ios";
import { WorkspaceTabDock } from "./workspace/WorkspaceTabDock";
import { NAVIGATION_TAB_ORDER } from "./workspace/navigation-tab-order";
import { workspaceUsesColumns } from "./workspace/workspace-tabs-state";
import { useWorkspaceCompose } from "./workspace/useWorkspaceCompose";
import { selectedIssueKeyOf } from "../issues/issueParams";
import { isSettingsRoute, settingsOpenIn } from "../settings/settings-navigation";
import { workspaceRoutesOf } from "./workspace-overlay-routes";
import { setNativelyPoppingWorkspaceRoute } from "./workspace/workspace-detail-selection";
import { threadSelectionDeferral } from "./deferred-navigation";
import { useCollapsedSplitColumn } from "./useCollapsedSplitColumn";
import { useDeviceType, useNativeLayoutMetrics } from "../../native/native-layout-metrics";

import { useAdaptiveWorkspaceLayout, useWorkspacePaneState } from "./AdaptiveWorkspaceLayout";
import { WorkspacePaneDivider } from "./workspace-pane-divider";
import { WorkspaceEmptyDetail } from "./WorkspaceEmptyDetail";
import { NativeColumnContent as ColumnContent } from "../../native/NativeColumnContent.ios";
import {
  modalEnvelopeOptions,
  V5CardStackView,
  V5StackView,
} from "../../native/createV5StackNavigator.ios";
import {
  useNativeWorkspaceColumnsReady,
  useNativeWorkspaceColumnsSupported,
} from "../../native/NativeWorkspaceColumns";
import { V5StackHeader } from "../../native/V5StackHeader.ios";
import { InspectorColumnScreens } from "./inspector-host";
import { PaneContext } from "../../components/ui/Pane";
import { useWorkspaceSidebarHeaderItem } from "./useWorkspaceSidebarHeaderItem";
import type { AppNativeStackNavigationOptions } from "../../native/StackHeader";
import {
  detailScreenKey,
  nativeWorkspacePopAction,
  nextDetailScreenKeys,
  projectWorkspaceStack,
  partitionStackPresentations,
  reconcileStackScreens,
  isPresentedRoute,
} from "../../native/workspace-stack-projection";
import {
  NativePrimaryColumnContext,
  NativeWorkspaceInspectorContext,
  NativeWorkspaceModeContext,
  NativeWorkspaceTabActivityContext,
  WorkspaceSlotOptionsContext,
  slotScreenOptions,
} from "../../native/v5-workspace-context";

type ViewProps = ComponentProps<typeof NativeStackView>;
type Descriptor = ViewProps["descriptors"][string];
type Route = ViewProps["state"]["routes"][number];

const isPullRequestRoute = (route: Route) =>
  route.name === "PullRequest" ||
  route.name === "PullRequestFile" ||
  route.name === "PullRequestFiles";

const isIssueRoute = (route: Route) => route.name.startsWith("Issue");

function ColumnScreen(props: {
  readonly descriptor: Descriptor;
  readonly screenKey?: string;
  readonly primary?: boolean;
  readonly attached?: boolean;
  readonly animatesPush?: boolean;
  readonly selectedThreadKey?: string | null;
  readonly selectedPullRequestKey?: string | null;
  readonly selectedIssueKey?: string | null;
  readonly onDismiss: (routeKey: string, native: boolean) => void;
  readonly onAppearance: (
    type: "willAppear" | "didAppear" | "willDisappear" | "didDisappear",
    key: string,
  ) => void;
  readonly navigation: ViewProps["navigation"];
  readonly footer?: ReactNode;
}) {
  const { descriptor } = props;
  const { layout } = useAdaptiveWorkspaceLayout();
  // A collapsed split shows the primary column as the page itself, not as a sidebar.
  const sidebar = props.primary === true && layout.usesSplitView;
  // Options a screen set inside this workspace tab slot, over its route's.
  const options = slotScreenOptions(
    use(WorkspaceSlotOptionsContext),
    descriptor.route.key,
    descriptor.options,
  );
  const [presented, setPresented] = useState(false);
  const primaryColumn = props.primary
    ? {
        presented,
        selectedThreadKey: props.selectedThreadKey ?? null,
        selectedPullRequestKey: props.selectedPullRequestKey ?? null,
        selectedIssueKey: props.selectedIssueKey ?? null,
      }
    : null;
  const key = descriptor.route.key;
  return (
    <Stack.Screen
      screenKey={props.screenKey ?? key}
      activityMode={props.attached === false ? "detached" : "attached"}
      animatesPush={props.animatesPush}
      onDismiss={() => props.onDismiss(key, false)}
      onNativeDismiss={() => props.onDismiss(key, true)}
      onWillAppear={() => {
        props.onAppearance("willAppear", key);
        props.navigation.emit({ type: "transitionStart", target: key, data: { closing: false } });
      }}
      onDidAppear={() => {
        setPresented(true);
        props.onAppearance("didAppear", key);
        props.navigation.emit({ type: "transitionEnd", target: key, data: { closing: false } });
      }}
      onWillDisappear={() => {
        setPresented(false);
        props.onAppearance("willDisappear", key);
        props.navigation.emit({ type: "transitionStart", target: key, data: { closing: true } });
      }}
      onDidDisappear={() => {
        props.onAppearance("didDisappear", key);
        props.navigation.emit({ type: "transitionEnd", target: key, data: { closing: true } });
      }}
    >
      <PaneContext value={sidebar ? "sidebar" : "content"}>
        <NavigationContext value={descriptor.navigation}>
          <NavigationRouteContext value={descriptor.route}>
            <V5StackHeader
              options={options}
              canGoBack={!props.primary}
              column={props.primary ? "primary" : "detail"}
            />
            <ColumnContent
              primary={sidebar}
              column={props.primary ? "primary" : undefined}
              insetHorizontally={
                (options as AppNativeStackNavigationOptions).nativeContentInsetHorizontally
              }
            >
              <NativePrimaryColumnContext value={primaryColumn}>
                {/* The Settings slot swaps pages here; its column keeps its measured insets. */}
                <Fragment key={key}>{descriptor.render()}</Fragment>
              </NativePrimaryColumnContext>
            </ColumnContent>
            {props.footer}
          </NavigationRouteContext>
        </NavigationContext>
      </PaneContext>
    </Stack.Screen>
  );
}

function EmptyDetailHeader() {
  const sidebarItem = useWorkspaceSidebarHeaderItem();
  return (
    <V5StackHeader
      options={{
        headerShown: true,
        title: "",
        unstable_headerLeftItems: () => (sidebarItem ? [sidebarItem] : []),
      }}
      canGoBack={false}
      column="detail"
    />
  );
}

function WorkspaceColumns(
  props: ViewProps & { readonly primary: Route; readonly detail: Route[] },
) {
  const gt = useGT();
  const {
    layout,
    setPrimarySidebarVisible,
    toggleAuxiliaryPane,
    startNewTask,
    openWorkspaceTab,
    nativeInspectorWidth,
    setNativeInspectorWidth,
  } = useAdaptiveWorkspaceLayout();
  const { panes, sidebarByOrientation } = useWorkspacePaneState();
  const deviceType = useDeviceType();
  // UIKit can reserve a blank column if a rotation hides the inspector but still gives it a width.
  const inspectorWidth = panes.supportsAuxiliaryPane ? nativeInspectorWidth : 0;
  const resizeStartWidth = useRef(inspectorWidth);
  const settingsDetailIn = (detail: readonly Route[]) =>
    layout.usesSplitView && detail[0] && isSettingsRoute(detail[0].name) ? detail[0] : undefined;
  // Split screens must remain mounted while UIKit animates a detached route away.
  const [screens, setScreens] = useState({
    routes: props.detail,
    descriptors: props.descriptors,
    observedRoutes: props.detail,
    observedDescriptors: props.descriptors,
    completed: new Set<string>(),
    screenKeys: nextDetailScreenKeys(
      { slot: undefined, byRoute: {} },
      new Set(),
      props.detail,
      settingsDetailIn(props.detail)?.key,
    ),
  });
  const settingsSlot = settingsDetailIn(props.detail);
  if (
    screens.observedRoutes !== props.detail ||
    screens.observedDescriptors !== props.descriptors ||
    screens.screenKeys.slot !== settingsSlot?.key
  ) {
    const active = new Set(props.detail.map((route) => route.key));
    const routes = reconcileStackScreens(screens.routes, props.detail, screens.completed).filter(
      // The slot's native screen stays; the pages it showed, and any above them, just go.
      (route) => !settingsSlot || active.has(route.key) || !isSettingsRoute(route.name),
    );
    const retained = new Set(routes.map((route) => route.key));
    setScreens({
      routes,
      descriptors: Object.fromEntries(
        Object.entries({ ...screens.descriptors, ...props.descriptors }).filter(([key]) =>
          retained.has(key),
        ),
      ),
      observedRoutes: props.detail,
      observedDescriptors: props.descriptors,
      completed: new Set([...screens.completed].filter((key) => active.has(key))),
      screenKeys: nextDetailScreenKeys(
        screens.screenKeys,
        new Set(screens.routes.map((route) => route.key)),
        routes,
        settingsSlot?.key,
      ),
    });
  }

  const workspaceTabs = useWorkspaceTabs();
  const selectedTab = workspaceTabs?.state.selectedTab;
  const settingsOpen = workspaceTabs?.settingsOpen ?? false;
  const openNewTask = startNewTask;
  // The cover detail rail needs room for thread tools above the fixed tabs.
  const compose = useWorkspaceCompose();
  // Animating a detail change during prewarm can leave the columns at their pre-rotation size.
  // The page a tab opens with should also appear in place on first selection.
  const tabActivity = use(NativeWorkspaceTabActivityContext);
  const headerOnly = tabActivity?.headerOnly === true;
  const [shownPages, setShownPages] = useState({ headerOnly, keys: new Set<string>() });
  if (shownPages.headerOnly !== headerOnly)
    setShownPages({
      headerOnly,
      keys: headerOnly ? new Set() : new Set(props.detail.map((route) => route.key)),
    });
  const inspector = use(NativeWorkspaceInspectorContext);
  const activeDetailKey = props.detail.at(-1)?.key;
  // Every retained tab has its own split, and a column opened in a hidden one can stay open. The
  // page that registers an inspector is on top, and its tab keeps it until another page registers:
  // that happens after a push or pop commits, and letting go in between would close the column.
  const tabActive = tabActivity?.active === true;
  const [owned, setOwned] = useState<{ tabActive: boolean; routeKey: string | undefined }>({
    tabActive,
    routeKey: undefined,
  });
  let ownedRouteKey = owned.routeKey;
  if (activeDetailKey !== undefined && activeDetailKey === inspector.routeKey)
    ownedRouteKey = activeDetailKey;
  // A tab reopens on its own page, which may not be the one it owned.
  else if (tabActive && !owned.tabActive) ownedRouteKey = undefined;
  if (owned.tabActive !== tabActive || owned.routeKey !== ownedRouteKey)
    setOwned({ tabActive, routeKey: ownedRouteKey });
  const showInspector =
    tabActive &&
    inspector.visible &&
    ownedRouteKey !== undefined &&
    ownedRouteKey === inspector.routeKey;
  const hideInspector = () => {
    if (showInspector) toggleAuxiliaryPane();
  };
  const compactColumn = activeDetailKey ? "secondary" : "primary";
  const hostRef = useRef<SplitHostCommands>(null);
  // An edge swipe makes UIKit prefer the sidebar docked, and it docks it on a later column or size
  // change. The split applies our mode again only when a mode prop changes. A portrait mode equal to
  // the preferred one means the same as none, so switching between the two reapplies ours alone.
  const [repeatsDisplayMode, setRepeatsDisplayMode] = useState(false);
  const { followAppearance, onCollapse, onExpand } = useCollapsedSplitColumn({
    hostRef,
    usesSplitView: layout.usesSplitView,
    compactColumn,
    primaryKey: props.primary.key,
    navigation: props.navigation,
  });
  const threadParams = props.detail.findLast((route) => route.name === "Thread")?.params;
  const pullRequestParams = props.detail.findLast(isPullRequestRoute)?.params;
  const selectedPullRequestKey =
    pullRequestParams &&
    "environmentId" in pullRequestParams &&
    "host" in pullRequestParams &&
    "repository" in pullRequestParams &&
    "number" in pullRequestParams &&
    typeof pullRequestParams.environmentId === "string" &&
    typeof pullRequestParams.host === "string" &&
    typeof pullRequestParams.repository === "string" &&
    typeof pullRequestParams.number === "number"
      ? `${pullRequestParams.environmentId}:${pullRequestParams.host}:${pullRequestParams.repository}:${pullRequestParams.number}`
      : null;
  const selectedIssueKey = selectedIssueKeyOf(props.detail.findLast(isIssueRoute)?.params);
  const selectedThreadKey =
    threadParams &&
    "environmentId" in threadParams &&
    "threadId" in threadParams &&
    typeof threadParams.environmentId === "string" &&
    typeof threadParams.threadId === "string"
      ? scopedThreadKey(
          EnvironmentId.make(threadParams.environmentId),
          ThreadId.make(threadParams.threadId),
        )
      : null;
  const handleNativeDismiss = (key: string, native: boolean) => {
    setScreens((current) => ({
      ...current,
      routes: current.routes.filter((route) => route.key !== key),
      completed: new Set([...current.completed, key]),
    }));
    if (native) {
      const state = props.navigation.getState();
      const action = nativeWorkspacePopAction(state, key);
      if (action) props.navigation.dispatch(action);
    }
  };

  const primary = props.descriptors[props.primary.key];
  if (!primary) return null;
  const primaryColumnWidth = nativeSidebarColumnWidth(layout);
  const preferredDisplayMode = sidebarByOrientation
    ? sidebarDisplayMode(sidebarByOrientation.landscape, false)
    : sidebarDisplayMode(
        // UIKit applies the mode as a collapsed split expands, before the new width reaches
        // JS, so a collapsed split already carries the sidebar the expanded one will show.
        (layout.usesSplitView ? panes.primarySidebarVisible : panes.primarySidebarWhenExpanded) ||
          (!layout.usesSplitView && !activeDetailKey),
        layout.variant === "medium",
      );
  const portraitMode = sidebarByOrientation
    ? sidebarDisplayMode(sidebarByOrientation.portrait, true)
    : preferredDisplayMode;
  const portraitDisplayMode =
    portraitMode === preferredDisplayMode && !repeatsDisplayMode ? undefined : portraitMode;
  return (
    <Split.Host
      ref={hostRef}
      testID="adaptive-workspace-layout"
      preferredSplitBehavior={
        !sidebarByOrientation && layout.variant === "medium" ? "overlay" : "tile"
      }
      portraitPreferredSplitBehavior={sidebarByOrientation ? "overlay" : undefined}
      portraitPreferredDisplayMode={portraitDisplayMode}
      primaryBackgroundStyle={deviceType === "pad" ? "none" : "default"}
      topColumnForCollapsing={compactColumn}
      onCollapse={onCollapse}
      onExpand={() => {
        onExpand();
        // Native callbacks can outlive the render that created them, so decide from the live
        // router state. An expanded split has columns, so its tab gets a page beside the list.
        const live = props.navigation.getState();
        const { workspace } = workspaceRoutesOf(live.routes.slice(0, live.index + 1));
        if (workspace.some((route) => route.name !== "Home" && route.name !== "Settings")) return;
        const tab = workspace.some((route) => route.name === "Settings")
          ? "settings"
          : NAVIGATION_TAB_ORDER.find((candidate) => workspaceTabs?.isTabActive(candidate));
        openWorkspaceTab(tab ?? "threads", { columns: true, keepPages: true });
      }}
      preferredDisplayMode={preferredDisplayMode}
      onDisplayModeWillChange={({ nativeEvent: { currentDisplayMode, nextDisplayMode } }) => {
        if (layout.variant === "medium") {
          if (nextDisplayMode === "oneOverSecondary") setPrimarySidebarVisible(true);
          else if (nextDisplayMode === "secondaryOnly") setPrimarySidebarVisible(false);
          return;
        }
        // The swiped-in sidebar is leaving, to hidden or, when the app is left with it open, to docked.
        // As a transition, the repeat does not hold up a thread that was picked from it.
        if (
          currentDisplayMode === "oneOverSecondary" &&
          layout.usesSplitView &&
          preferredDisplayMode === "secondaryOnly"
        )
          startTransition(() => setRepeatsDisplayMode((repeats) => !repeats));
      }}
      displayModeButtonVisibility="never"
      presentsWithGesture
      showInspector={showInspector}
      onInspectorHide={hideInspector}
      columnMetrics={{
        minimumPrimaryColumnWidth: layout.variant === "medium" ? primaryColumnWidth : 280,
        maximumPrimaryColumnWidth:
          layout.variant === "medium" ? primaryColumnWidth : Math.max(380, primaryColumnWidth),
        preferredPrimaryColumnWidthOrFraction: primaryColumnWidth,
        minimumSecondaryColumnWidth: INSPECTOR_MIN_MAIN_WIDTH,
        // UIKit can retain its automatic width despite a new preference; constrain both edges.
        minimumInspectorColumnWidth: inspectorWidth,
        maximumInspectorColumnWidth: inspectorWidth,
        preferredInspectorColumnWidthOrFraction: inspectorWidth,
      }}
    >
      <Split.Column>
        <Stack.Host>
          <ColumnScreen
            descriptor={primary}
            primary
            footer={deviceType === "pad" ? <WorkspaceTabDock placement="column" /> : undefined}
            selectedThreadKey={selectedThreadKey}
            selectedPullRequestKey={selectedPullRequestKey}
            selectedIssueKey={selectedIssueKey}
            onDismiss={handleNativeDismiss}
            onAppearance={followAppearance}
            navigation={props.navigation}
          />
        </Stack.Host>
      </Split.Column>
      <Split.Column>
        <Stack.Host>
          <Stack.Screen
            screenKey="workspace-empty"
            activityMode={layout.usesSplitView && !activeDetailKey ? "attached" : "detached"}
          >
            <PaneContext value="content">
              <EmptyDetailHeader />
            </PaneContext>
            <ColumnContent column="empty-detail">
              <WorkspaceEmptyDetail
                tab={settingsOpen ? "settings" : selectedTab}
                onStartNewTask={
                  // The Duo's sidebar carries compose; iPad also offers the empty-state action.
                  deviceType === "duo-unfolded" && compose ? undefined : openNewTask
                }
              />
            </ColumnContent>
          </Stack.Screen>
          {screens.routes.map((route) => {
            const descriptor = props.descriptors[route.key] ?? screens.descriptors[route.key];
            const screenKey = detailScreenKey(screens.screenKeys, route.key);
            return descriptor ? (
              <ColumnScreen
                key={screenKey}
                screenKey={screenKey}
                descriptor={descriptor}
                attached={props.detail.some((current) => current.key === route.key)}
                animatesPush={!headerOnly && !shownPages.keys.has(route.key)}
                onDismiss={handleNativeDismiss}
                onAppearance={followAppearance}
                navigation={props.navigation}
              />
            ) : null;
          })}
        </Stack.Host>
      </Split.Column>
      <InspectorColumnScreens
        content={inspector.content}
        onClose={hideInspector}
        overlay={
          showInspector ? (
            <GestureHandlerRootView
              style={[StyleSheet.absoluteFill, { zIndex: 100 }]}
              pointerEvents="box-none"
              collapsable={false}
            >
              <SafeAreaView style={{ flex: 1 }} edges={["left", "right"]} pointerEvents="box-none">
                <View className="flex-1" pointerEvents="box-none">
                  <View
                    className="absolute inset-y-0 left-0 w-[22px] flex-row"
                    pointerEvents="box-none"
                  >
                    <WorkspacePaneDivider
                      accessibilityLabel={gt`Resize inspector`}
                      currentWidth={inspectorWidth}
                      resizeDirection={-1}
                      onResizeStart={() => {
                        resizeStartWidth.current = inspectorWidth;
                      }}
                      onResizeBy={(delta) =>
                        setNativeInspectorWidth(resizeStartWidth.current + delta)
                      }
                    />
                  </View>
                </View>
              </SafeAreaView>
            </GestureHandlerRootView>
          ) : null
        }
      />
    </Split.Host>
  );
}

/**
 * Native Back takes a card off UIKit's stack when the pop starts. A selection that mounts before
 * the pop ends makes react-native-screens drop Home in that card's place, leaving the selection
 * with no Back, so opening a thread or a Settings page waits until UIKit finishes or cancels the
 * pop.
 */
function followNativeCardPop(key: string | null) {
  setNativelyPoppingWorkspaceRoute(key);
  threadSelectionDeferral.hold(key !== null);
}

function WorkspaceStackView(props: ViewProps & { readonly nativeColumns: boolean }) {
  const { layout } = useAdaptiveWorkspaceLayout();
  const deviceType = useDeviceType();
  const workspace = useWorkspaceTabs()!;
  // Native dismiss commits the route pop after the transition. Restore the dock
  // when the primary screen starts appearing, including interactive back gestures.
  const [primaryVisible, setPrimaryVisible] = useState(false);
  const metrics = useNativeLayoutMetrics();
  const projection = projectWorkspaceStack(props.state, (route) => {
    return isPresentedRoute(props.descriptors[route.key]?.options);
  });
  // The root's willDisappear reaches JS frames into the push, so hide the dock in the commit that
  // pushes; the native events still own every later change, including back gestures.
  const topDetailKey = projection.detail.at(-1)?.key;
  const [pushedDetailKey, setPushedDetailKey] = useState(topDetailKey);
  if (pushedDetailKey !== topDetailKey) {
    setPushedDetailKey(topDetailKey);
    if (topDetailKey !== undefined && primaryVisible) setPrimaryVisible(false);
  }
  // Detail-only histories must stay single-stack: placeholder descriptors cannot own sidebar actions or setOptions.
  const primaryRoute = projection.primary;
  if (!primaryRoute) return <V5StackView {...props} />;
  const primaryDescriptor = props.descriptors[primaryRoute.key]!;
  const descriptors = props.descriptors;
  const baseRoute = { key: `${props.state.key}:workspace`, name: "Workspace" };
  const visibleRoute = projection.detail.at(-1) ?? primaryRoute;
  const workspacePage = !workspaceUsesColumns(workspace.state.selectedTab, workspace.settingsOpen);
  const baseDescriptor: Descriptor = {
    ...primaryDescriptor,
    navigation: props.descriptors[visibleRoute.key]!.navigation,
    // Identify the real visible route under the stable envelope key, or useIsFocused closes media viewers.
    route: visibleRoute,
    // iOS takes the status bar style from this envelope screen, not from the screens inside the tabs.
    options: { headerShown: false, statusBarStyle: primaryDescriptor.options.statusBarStyle },
    render: () => (
      <WorkspaceNativeTabs
        tabsInSidebarColumn={props.nativeColumns && !workspacePage && deviceType === "pad"}
        hidden={
          projection.detail.length > 0 &&
          !primaryVisible &&
          !layout.usesSplitView &&
          (metrics?.verticalBarEdge ?? "none") === "none"
        }
      >
        {(slotWorkspace, headerOnly) => {
          // A tab not shown yet renders the page opening it shows, under the key it opens with,
          // so that page is already on screen in the tab when it's selected.
          const tab = slotWorkspace.settingsOpen ? "settings" : slotWorkspace.state.selectedTab;
          const page = headerOnly
            ? (workspaceTabPage(props.state, tab, currentWorkspaceSelections(), {
                columns: workspaceTabColumns(Platform.OS, tab, layout.usesSplitView),
                check: workspaceSelectionCheck,
                seedPullRequest: withKnownPullRequestSummary,
              }) as Route | undefined)
            : undefined;
          const detail = headerOnly ? (page ? [page] : []) : projection.detail;
          const slotDescriptors =
            page && !descriptors[page.key]
              ? { ...descriptors, [page.key]: props.describe(page, true) }
              : descriptors;
          return props.nativeColumns &&
            workspaceUsesColumns(slotWorkspace.state.selectedTab, slotWorkspace.settingsOpen) ? (
            <WorkspaceColumns
              {...props}
              descriptors={slotDescriptors}
              primary={primaryRoute}
              detail={detail}
            />
          ) : (
            <V5CardStackView
              {...props}
              onRootVisibilityChange={setPrimaryVisible}
              onNativePopChange={followNativeCardPop}
              descriptors={slotDescriptors}
              state={{
                ...props.state,
                routes: [primaryRoute, ...detail],
                index: detail.length,
                preloadedRoutes: [],
              }}
            />
          );
        }}
      </WorkspaceNativeTabs>
    ),
  };
  const overlays = partitionStackPresentations(projection.overlays, (route) => {
    return isPresentedRoute(props.descriptors[route.key]?.options);
  });
  const routes = [baseRoute, ...overlays.map((group) => group[0]!)];
  return (
    <NativeStackView
      presentationEnvelope
      {...props}
      state={{ ...props.state, routes, index: routes.length - 1, preloadedRoutes: [] }}
      descriptors={{
        ...Object.fromEntries(
          overlays.map((group) => {
            const route = group[0]!;
            const descriptor = props.descriptors[route.key]!;
            const visibleRoute = group.at(-1)!;
            return [
              route.key,
              {
                ...descriptor,
                navigation: props.descriptors[visibleRoute.key]!.navigation,
                route: visibleRoute,
                options: modalEnvelopeOptions(descriptor.options),
                // Before iOS 26 the JS columns wrap this whole navigator in the content pane.
                render: () => (
                  <PaneContext value={null}>
                    <V5CardStackView
                      {...props}
                      state={{
                        ...props.state,
                        routes: group,
                        index: group.length - 1,
                        preloadedRoutes: [],
                      }}
                    />
                  </PaneContext>
                ),
              },
            ];
          }),
        ),
        [baseRoute.key]: baseDescriptor,
      }}
    />
  );
}

function WorkspaceStackNavigator({
  id,
  initialRouteName,
  UNSTABLE_routeNamesChangeBehavior,
  children,
  layout,
  screenListeners,
  screenOptions,
  screenLayout,
  UNSTABLE_router,
  ...rest
}: NativeStackNavigatorProps) {
  const usesNativeWorkspaceColumns = useNativeWorkspaceColumnsSupported();
  const nativeWorkspaceColumnsReady = useNativeWorkspaceColumnsReady();
  const { state, describe, descriptors, navigation, NavigationContent } = useNavigationBuilder<
    StackNavigationState<ParamListBase>,
    StackRouterOptions,
    StackActionHelpers<ParamListBase>,
    NativeStackNavigationOptions,
    NativeStackNavigationEventMap
  >(StackRouter, {
    id,
    initialRouteName,
    UNSTABLE_routeNamesChangeBehavior,
    children,
    layout,
    screenListeners,
    screenOptions,
    screenLayout,
    UNSTABLE_router,
  });
  if (!nativeWorkspaceColumnsReady) return null;
  const settingsOpen = settingsOpenIn(
    state.routes.slice(0, state.index + 1).filter((route) => {
      return !isPresentedRoute(descriptors[route.key]?.options);
    }),
  );
  return (
    <NativeWorkspaceModeContext value={usesNativeWorkspaceColumns}>
      <NavigationContent>
        <WorkspaceTabsProvider settingsOpen={settingsOpen}>
          <WorkspaceStackView
            nativeColumns={usesNativeWorkspaceColumns}
            {...rest}
            state={state}
            describe={describe}
            descriptors={descriptors}
            navigation={navigation}
          />
        </WorkspaceTabsProvider>
      </NavigationContent>
    </NativeWorkspaceModeContext>
  );
}

type WorkspaceTypeBag<
  ParamList extends ParamListBase,
  NavigatorID extends string | undefined,
> = Omit<NativeStackTypeBag<ParamList, NavigatorID>, "Navigator"> & {
  Navigator: typeof WorkspaceStackNavigator;
};

export function createWorkspaceStackNavigator<
  const ParamList extends ParamListBase,
  const NavigatorID extends string | undefined = string | undefined,
  const TypeBag extends NavigatorTypeBagBase = WorkspaceTypeBag<ParamList, NavigatorID>,
  const Config extends StaticConfig<TypeBag> = StaticConfig<TypeBag>,
>(config?: Config): TypedNavigator<TypeBag, Config> {
  return createNavigatorFactory(WorkspaceStackNavigator)(config);
}

function sidebarDisplayMode(visible: boolean, overlay: boolean) {
  if (!visible) return "secondaryOnly";
  return overlay ? "oneOverSecondary" : "oneBesideSecondary";
}
