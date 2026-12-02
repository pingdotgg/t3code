import { type ReactNode, useCallback, useLayoutEffect, useMemo, useState } from "react";
import {
  createNavigatorFactory,
  type DefaultNavigatorOptions,
  NativeSplitHost,
  NavigationProvider,
  NavigationSplit,
  type ParamListBase,
  shownDisplayMode,
  type SplitActionHelpers,
  type SplitBehavior,
  type SplitDisplayMode,
  type SplitNavigationOptions,
  type SplitNavigationProp,
  SplitRouter,
  SplitViewContext,
  StackActions,
  type StackActionHelpers,
  type StackNavigationState,
  type StackRouterOptions,
  StackScreen,
  type TypedNavigator,
  useNavigationBuilder,
  useSplitLayout,
} from "nitro-ui-navigation";
import { useRootContext } from "nitro-ui-renderer";

import type { TabRoutes } from "../routes.ts";
import {
  GroupStack,
  isPresentedOptions,
  type Presentation,
  PresentedGroup,
} from "./createSheetStackNavigator.tsx";
import { clearTabSplitLayout, reportTabSplitLayout, SplitRoleContext } from "./splitView.ts";

export interface SheetSplitNavigationOptions extends SplitNavigationOptions {
  readonly presentation?: Presentation;
  /** A sheet's heights as fractions of the largest, smallest first; 1 is full height. */
  readonly sheetDetents?: readonly number[];
  readonly sharedElementId?: string;
}

type NavigatorProps = DefaultNavigatorOptions<
  ParamListBase,
  undefined,
  StackNavigationState<ParamListBase>,
  SheetSplitNavigationOptions,
  {},
  SplitNavigationProp<ParamListBase>
> &
  StackRouterOptions & {
    readonly tabName?: keyof TabRoutes;
    readonly collapsed?: boolean;
    readonly displayMode?: SplitDisplayMode;
    readonly onDisplayModeChange?: (displayMode: Exclude<SplitDisplayMode, "automatic">) => void;
    readonly splitBehavior?: SplitBehavior;
    readonly showsSidebarToggle?: boolean;
    readonly sidebarWidth?: number;
    readonly minimumSidebarWidth?: number;
    readonly maximumSidebarWidth?: number;
    readonly inspectorWidth?: number;
    readonly minimumDetailWidth?: number;
    readonly placeholder?: ReactNode;
  };

type Builder = ReturnType<
  typeof useNavigationBuilder<
    StackNavigationState<ParamListBase>,
    StackRouterOptions,
    StackActionHelpers<ParamListBase> & SplitActionHelpers<ParamListBase>,
    SheetSplitNavigationOptions,
    {}
  >
>;
type Route = Builder["state"]["routes"][number];

function isInspector(node: ReactNode) {
  return node !== undefined && node !== null && typeof node !== "boolean" && node !== "";
}

/**
 * nitro-ui-navigation's native split navigator combined with apps/mobile's presented sheet/modal
 * groups. Base card routes live inside `NativeSplitHost` (first route = sidebar, subsequent card
 * routes = detail column, collapsing automatically to a single stack on compact phones); presented
 * routes open via `PresentedGroup` over the split view with their own nested stack.
 */
function SheetSplitNavigator({
  tabName,
  collapsed = false,
  displayMode = "sidebarBesideDetail",
  onDisplayModeChange,
  splitBehavior = "tile",
  showsSidebarToggle = true,
  sidebarWidth = 336,
  minimumSidebarWidth = 300,
  maximumSidebarWidth = 380,
  inspectorWidth = 320,
  minimumDetailWidth = 360,
  placeholder,
  ...props
}: NavigatorProps) {
  const { state, navigation, descriptors, render } = useNavigationBuilder<
    StackNavigationState<ParamListBase>,
    StackRouterOptions,
    StackActionHelpers<ParamListBase> & SplitActionHelpers<ParamListBase>,
    SheetSplitNavigationOptions,
    {}
  >(SplitRouter, props);
  const parent = useRootContext();
  const [split] = useState(() => new NavigationSplit());
  const splitLayout = useSplitLayout(split, collapsed);
  const [showsInspector, setShowsInspector] = useState(false);
  const [inspectorRequest, setInspectorRequest] = useState<{ key: string } | undefined>(undefined);

  useLayoutEffect(() => {
    split.attachTo(parent);
    return () => {
      split.removeFromParent();
    };
  }, [split, parent]);

  useLayoutEffect(() => {
    if (tabName === undefined) return;
    reportTabSplitLayout(tabName, splitLayout);
  }, [tabName, splitLayout]);

  useLayoutEffect(() => {
    if (tabName === undefined) return;
    return () => clearTabSplitLayout(tabName);
  }, [tabName]);

  useLayoutEffect(() => {
    const subscription = split.addOnPopListener((count) => {
      const popped = navigation.getState().routes.slice(-count);
      const action = StackActions.pop(count);
      navigation.dispatch({ ...action, target: state.key });
      const routes = navigation.getState().routes;
      const kept = popped.some((route) => routes.some((other) => other.key === route.key));
      if (kept) {
        split.restoreScreens();
      }
    });
    return () => {
      subscription.remove();
    };
  }, [split, navigation, state.key]);

  useLayoutEffect(() => {
    if (onDisplayModeChange === undefined) return;
    const subscription = split.addOnDisplayModeChangedListener((mode) =>
      onDisplayModeChange(shownDisplayMode(mode)),
    );
    return () => {
      subscription.remove();
    };
  }, [split, onDisplayModeChange]);

  useLayoutEffect(() => {
    const subscription = split.addOnInspectorHiddenListener(() => setShowsInspector(false));
    return () => {
      subscription.remove();
    };
  }, [split]);

  const groups: Route[][] = [];
  for (const route of state.routes) {
    const options = descriptors[route.key]?.options ?? {};
    if (groups.length === 0 || isPresentedOptions(options)) groups.push([]);
    groups.at(-1)?.push(route);
  }
  const [base = [], ...presented] = groups;

  const focused = base[base.length - 1];
  const focusedDescriptor = focused === undefined ? undefined : descriptors[focused.key];
  const inspector = focusedDescriptor?.options.inspector;
  const hasInspector = isInspector(inspector);
  const requested = inspectorRequest === undefined ? undefined : descriptors[inspectorRequest.key];
  const isRequestShown = requested !== undefined && isInspector(requested.options.inspector);
  const isInspectorVisible = (showsInspector || isRequestShown) && hasInspector;
  useLayoutEffect(() => {
    if (inspectorRequest === undefined) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      setInspectorRequest((current) => (current === inspectorRequest ? undefined : current));
      if (isRequestShown) {
        setShowsInspector(true);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [inspectorRequest, isRequestShown]);

  const showSidebar = useCallback(() => split.showSidebar(), [split]);
  const hideSidebar = useCallback(() => split.hideSidebar(), [split]);
  const showInspector = useCallback(() => {
    const current = navigation.getState();
    const route = current.routes[current.index];
    if (route !== undefined) {
      setInspectorRequest({ key: route.key });
    }
  }, [navigation]);
  const hideInspector = useCallback(() => {
    setInspectorRequest(undefined);
    setShowsInspector(false);
  }, []);

  const splitView = useMemo(
    () => ({
      isCollapsed: splitLayout.isCollapsed,
      displayMode: splitLayout.displayMode,
      showSidebar,
      hideSidebar,
      isInspectorVisible,
      showInspector,
      hideInspector,
    }),
    [splitLayout, showSidebar, hideSidebar, isInspectorVisible, showInspector, hideInspector],
  );

  const dismissGroup = (rootKey: string) => {
    const current = navigation.getState();
    const index = current.routes.findIndex((route) => route.key === rootKey);
    if (index <= 0) return;
    navigation.dispatch({
      ...StackActions.pop(current.routes.length - index),
      target: current.key,
    });
  };

  const baseScreens = base.map((route, index) => {
    const descriptor = descriptors[route.key];
    if (descriptor === undefined) {
      throw new Error(`Missing descriptor for ${route.name}`);
    }
    const role = index === 0 ? "sidebar" : "detail";
    return (
      <StackScreen
        key={route.key}
        title={descriptor.options.title ?? route.name}
        headerShown={descriptor.options.headerShown ?? true}
        headerTintColor={descriptor.options.headerTintColor}
        presentation="card"
        onAndroidBackPress={descriptor.options.onAndroidBackPress}
        sharedElementId={descriptor.options.sharedElementId}
        sheetAllowedDetents={undefined}
        sheetInitialDetentIndex={undefined}
        sheetGrabberVisible={undefined}
        sheetCornerRadius={undefined}
        tabBarImage={undefined}
        tabBarSFSymbol={undefined}
        tabBarBadge={undefined}
      >
        <SplitRoleContext.Provider value={role}>{descriptor.render()}</SplitRoleContext.Provider>
      </StackScreen>
    );
  });

  const sidebar = base[0];
  const sidebarDescriptor = sidebar === undefined ? undefined : descriptors[sidebar.key];
  // Never mount placeholder UI on compact phones where only one column shows.
  let placeholderContent: ReactNode = null;
  if (!splitLayout.isCollapsed && placeholder !== undefined) {
    placeholderContent =
      sidebarDescriptor === undefined ? (
        placeholder
      ) : (
        <NavigationProvider
          route={sidebarDescriptor.route}
          navigation={sidebarDescriptor.navigation}
        >
          <SplitRoleContext.Provider value="detail">{placeholder}</SplitRoleContext.Provider>
        </NavigationProvider>
      );
  }

  let inspectorContent: ReactNode = null;
  if (focusedDescriptor !== undefined && hasInspector && isInspectorVisible) {
    inspectorContent = (
      <NavigationProvider
        key={focusedDescriptor.route.key}
        route={focusedDescriptor.route}
        navigation={focusedDescriptor.navigation}
      >
        <SplitRoleContext.Provider value="detail">{inspector}</SplitRoleContext.Provider>
      </NavigationProvider>
    );
  }

  const sheetStackOf = (routes: Route[]) => (
    <GroupStack navigation={navigation as never} stateKey={state.key}>
      {routes.map((route) => {
        const descriptor = descriptors[route.key];
        if (descriptor === undefined) throw new Error(`Missing descriptor for ${route.name}`);
        return (
          <StackScreen
            key={route.key}
            title={descriptor.options.title ?? route.name}
            headerShown={descriptor.options.headerShown ?? true}
            headerTintColor={descriptor.options.headerTintColor}
            presentation="card"
            onAndroidBackPress={descriptor.options.onAndroidBackPress}
            sharedElementId={descriptor.options.sharedElementId}
            sheetAllowedDetents={undefined}
            sheetInitialDetentIndex={undefined}
            sheetGrabberVisible={undefined}
            sheetCornerRadius={undefined}
            tabBarImage={undefined}
            tabBarSFSymbol={undefined}
            tabBarBadge={undefined}
          >
            <SplitRoleContext.Provider value="sheet">
              {descriptor.render()}
            </SplitRoleContext.Provider>
          </StackScreen>
        );
      })}
    </GroupStack>
  );

  const inspectorTitle = focusedDescriptor?.options.inspectorTitle ?? "";

  return render(
    <SplitViewContext.Provider value={splitView}>
      <NativeSplitHost
        split={split}
        collapsed={collapsed}
        displayMode={displayMode}
        splitBehavior={splitBehavior}
        showsSidebarToggle={showsSidebarToggle}
        sidebarWidth={sidebarWidth}
        minimumSidebarWidth={minimumSidebarWidth}
        maximumSidebarWidth={maximumSidebarWidth}
        inspectorVisible={isInspectorVisible}
        inspectorWidth={inspectorWidth}
        minimumDetailWidth={minimumDetailWidth}
        layout={{ flex: 1 }}
      >
        <StackScreen
          key="placeholder"
          title=""
          headerShown={sidebarDescriptor?.options.headerShown ?? true}
          headerTintColor={sidebarDescriptor?.options.headerTintColor}
          presentation="card"
          sharedElementId={undefined}
          sheetAllowedDetents={undefined}
          sheetInitialDetentIndex={undefined}
          sheetGrabberVisible={undefined}
          sheetCornerRadius={undefined}
          tabBarImage={undefined}
          tabBarSFSymbol={undefined}
          tabBarBadge={undefined}
        >
          {placeholderContent}
        </StackScreen>
        <StackScreen
          key="inspector"
          title={inspectorTitle}
          headerShown={true}
          headerTintColor={focusedDescriptor?.options.headerTintColor}
          presentation="modal"
          sharedElementId={undefined}
          sheetAllowedDetents={undefined}
          sheetInitialDetentIndex={undefined}
          sheetGrabberVisible={undefined}
          sheetCornerRadius={undefined}
          tabBarImage={undefined}
          tabBarSFSymbol={undefined}
          tabBarBadge={undefined}
        >
          {inspectorContent}
        </StackScreen>
        {baseScreens}
      </NativeSplitHost>
      {presented.map((routes) => {
        const root = routes[0];
        if (root === undefined) return null;
        const options = descriptors[root.key]?.options ?? {};
        return (
          <PresentedGroup
            key={root.key}
            presentation={options.presentation ?? "formSheet"}
            detents={options.sheetDetents ?? []}
            onDismiss={() => dismissGroup(root.key)}
          >
            {sheetStackOf(routes)}
          </PresentedGroup>
        );
      })}
    </SplitViewContext.Provider>,
  );
}

type SheetSplitTypeBag<ParamList extends ParamListBase> = {
  ParamList: ParamList;
  NavigatorID: undefined;
  State: StackNavigationState<ParamList>;
  ScreenOptions: SheetSplitNavigationOptions;
  EventMap: {};
  NavigationList: {
    [RouteName in keyof ParamList]: SplitNavigationProp<ParamList, RouteName>;
  };
  Navigator: typeof SheetSplitNavigator;
};

export const createSheetSplitNavigator: <ParamList extends ParamListBase>() => TypedNavigator<
  SheetSplitTypeBag<ParamList>
> = createNavigatorFactory(SheetSplitNavigator);
