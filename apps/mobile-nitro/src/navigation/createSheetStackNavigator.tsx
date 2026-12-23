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
  NativeStackHost,
  NavigationStack,
  StackActions,
  type StackNavigationOptions,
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

export interface SheetDismissOptions {
  /** While set, a sheet stays open when the user taps outside or swipes; `dismiss` closes it. */
  readonly onDismissPrevented?: ((dismiss: () => void) => void) | undefined;
}

/** The navigation prop of a presented route, whose options the library's own type lacks. */
export interface SheetDismissNavigation {
  readonly setOptions: (options: SheetDismissOptions) => void;
}

export interface SheetStackNavigationOptions extends Omit<StackNavigationOptions, "presentation"> {
  readonly presentation?: Presentation;
  /** A sheet's heights as fractions of the largest, smallest first; 1 is full height. */
  readonly sheetDetents?: readonly number[];
}

interface ModalHostProps extends SharedViewProps {
  readonly modal: ModalScreen;
  readonly presentation: string;
  readonly detents: number[];
  readonly onDismiss: () => void;
  readonly onDismissPrevented: (() => void) | undefined;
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
  onDismissPrevented: (view, listener) => {
    view.setOnDismissPrevented(listener);
  },
});

export const isPresentedOptions = (options: SheetStackNavigationOptions) =>
  options.presentation !== undefined && options.presentation !== "card";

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
  readonly onDismissPrevented?: (() => void) | undefined;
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
      onDismissPrevented={props.onDismissPrevented}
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
