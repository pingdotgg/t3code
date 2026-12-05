import { ModalScreen } from "app-t3uikit";
import {
  type ReactNode,
  useCallback,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import {
  createNavigatorFactory,
  type DefaultNavigatorOptions,
  NativeStackHost,
  NavigationStack,
  type ParamListBase,
  StackActions,
  type StackActionHelpers,
  type StackNavigationOptions,
  type StackNavigationProp,
  type StackNavigationState,
  StackRouter,
  type StackRouterOptions,
  StackScreen,
  type TypedNavigator,
  useNavigationBuilder,
} from "nitro-ui-navigation";
import {
  registerView,
  type SharedViewProps,
  useRootContext,
  type ViewController,
  ViewControllerContext,
  viewPropsSetters,
} from "nitro-ui-renderer";

/** How a route appears: pushed (`card`, the default), or presented over the routes before it. */
export type Presentation = "card" | "formSheet" | "pageSheet" | "fullScreenModal";

export interface SheetStackNavigationOptions extends Omit<StackNavigationOptions, "presentation"> {
  readonly presentation?: Presentation;
  /** A sheet's heights as fractions of the largest, smallest first; 1 is full height. */
  readonly sheetDetents?: readonly number[];
}

type NavigatorProps = DefaultNavigatorOptions<
  ParamListBase,
  undefined,
  StackNavigationState<ParamListBase>,
  SheetStackNavigationOptions,
  {},
  StackNavigationProp<ParamListBase>
> &
  StackRouterOptions;

type Builder = ReturnType<
  typeof useNavigationBuilder<
    StackNavigationState<ParamListBase>,
    StackRouterOptions,
    StackActionHelpers<ParamListBase>,
    SheetStackNavigationOptions,
    {}
  >
>;
type Route = Builder["state"]["routes"][number];

interface ModalHostProps extends SharedViewProps {
  readonly modal: ModalScreen;
  readonly presentation: string;
  readonly detents: number[];
  readonly onDismiss: () => void;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    ModalScreen: { view: ModalScreen; props: ModalHostProps };
  }
}

const ModalHost = registerView("ModalScreen", (props) => props.modal, {
  ...viewPropsSetters,
  presentation: (view, presentation) => {
    view.presentation = presentation;
  },
  detents: (view, detents) => {
    view.detents = detents;
  },
  onDismiss: (view, listener) => {
    view.setOnDismiss(listener);
  },
});

export const isPresentedOptions = (options: SheetStackNavigationOptions) =>
  options.presentation !== undefined && options.presentation !== "card";

/**
 * nitro-ui-navigation's stack with apps/mobile's presented routes. Like apps/mobile's
 * workspace stack, each presented route starts a group: it is presented over the group before
 * it, and the cards pushed after it push inside it, under its own navigation bar.
 */
function SheetStackNavigator(props: NavigatorProps) {
  const { state, navigation, descriptors, render } = useNavigationBuilder<
    StackNavigationState<ParamListBase>,
    StackRouterOptions,
    StackActionHelpers<ParamListBase>,
    SheetStackNavigationOptions,
    {}
  >(StackRouter, props);

  const groups: Route[][] = [];
  for (const route of state.routes) {
    const options = descriptors[route.key]?.options ?? {};
    if (groups.length === 0 || isPresentedOptions(options)) groups.push([]);
    groups.at(-1)?.push(route);
  }
  // A swipe can report after JS already removed the group, so count from the latest state.
  const dismissGroup = (rootKey: string) => {
    const current = navigation.getState();
    const index = current.routes.findIndex((route) => route.key === rootKey);
    if (index <= 0) return;
    navigation.dispatch({
      ...StackActions.pop(current.routes.length - index),
      target: current.key,
    });
  };
  const stackOf = (routes: Route[]) => (
    <GroupStack navigation={navigation} stateKey={state.key}>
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
            {descriptor.render()}
          </StackScreen>
        );
      })}
    </GroupStack>
  );

  const [base, ...presented] = groups;
  return render(
    <>
      {base === undefined ? null : stackOf(base)}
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
            {stackOf(routes)}
          </PresentedGroup>
        );
      })}
    </>,
  );
}

/** One group's native stack, embedded in the controller it renders in. */
export function GroupStack(props: {
  readonly navigation: { readonly dispatch: (action: never) => void };
  readonly stateKey: string;
  readonly children: ReactNode;
}) {
  const parent = useRootContext();
  const [stack] = useState(() => new NavigationStack());
  const { navigation, stateKey } = props;
  useLayoutEffect(() => {
    stack.attachTo(parent);
    const subscription = stack.addOnPopListener((count) => {
      navigation.dispatch({ ...StackActions.pop(count), target: stateKey } as never);
    });
    return () => {
      subscription.remove();
      stack.removeFromParent();
    };
  }, [stack, parent, navigation, stateKey]);
  return (
    <NativeStackHost stack={stack} layout={{ flex: 1 }}>
      {props.children}
    </NativeStackHost>
  );
}

export function PresentedGroup(props: {
  readonly presentation: Presentation | "inspectorSheet";
  readonly detents: readonly number[];
  readonly onDismiss: () => void;
  readonly children: ReactNode;
}) {
  const [modal] = useState(() => new ModalScreen());
  const size = useViewControllerSize(modal.viewController);
  // React detaches this ref before it tears down the content, so the snapshot still has it.
  const dismissOnUnmount = useCallback(() => () => modal.dismiss(), [modal]);
  return (
    <ModalHost
      modal={modal}
      ref={dismissOnUnmount}
      presentation={props.presentation}
      detents={[...props.detents]}
      onDismiss={props.onDismiss}
      layout={{ position: "absolute", top: 0, left: 0, width: size.width, height: size.height }}
    >
      <ViewControllerContext.Provider value={modal.viewController}>
        {props.children}
      </ViewControllerContext.Provider>
    </ModalHost>
  );
}

function createSizeStore(controller: ViewController) {
  let snapshot = { width: 0, height: 0 };
  return {
    getSnapshot: () => {
      const frame = controller.view.getFrame();
      if (frame.width !== snapshot.width || frame.height !== snapshot.height) {
        snapshot = { width: frame.width, height: frame.height };
      }
      return snapshot;
    },
    subscribe: (onChange: () => void) => controller.addOnSizeChangedListener(onChange).remove,
  };
}

/** nitro-ui-navigation's own (unexported) hook: the controller's view size, kept current. */
export function useViewControllerSize(controller: ViewController) {
  const store = useMemo(() => createSizeStore(controller), [controller]);
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

type SheetStackTypeBag<ParamList extends ParamListBase> = {
  ParamList: ParamList;
  NavigatorID: undefined;
  State: StackNavigationState<ParamList>;
  ScreenOptions: SheetStackNavigationOptions;
  EventMap: {};
  NavigationList: {
    [RouteName in keyof ParamList]: StackNavigationProp<ParamList, RouteName>;
  };
  Navigator: typeof SheetStackNavigator;
};

export const createSheetStackNavigator: <ParamList extends ParamListBase>() => TypedNavigator<
  SheetStackTypeBag<ParamList>
> = createNavigatorFactory(SheetStackNavigator);
