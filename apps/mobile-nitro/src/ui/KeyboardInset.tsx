import { useMemo, useSyncExternalStore } from "react";
import { KeyboardInsetView } from "app-t3uikit";
import {
  registerView,
  type SharedViewProps,
  useRootContext,
  viewPropsSetters,
} from "nitro-ui-renderer";

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    KeyboardInsetView: {
      view: KeyboardInsetView;
      props: SharedViewProps & { anchorsToEnd?: boolean; contentRise?: number };
    };
  }
}

/**
 * Keeps a screen clear of the keyboard natively: its last child rides the keyboard and the first
 * scroll view inside it gains the overlap as inset. Children lay out for the keyboard-hidden state.
 */
export const KeyboardInset = registerView("KeyboardInsetView", () => new KeyboardInsetView(), {
  ...viewPropsSetters,
  anchorsToEnd: (view, value) => {
    view.anchorsToEnd = value ?? false;
  },
  contentRise: (view, value) => {
    view.contentRise = value ?? 0;
  },
});

const NOOP_KEYBOARD_OPEN_STORE = {
  getSnapshot: () => false,
  subscribe: () => () => {},
};

/**
 * Whether a docked software keyboard is currently raised above the bottom safe area. Subscribes
 * only while `enabled` is true and re-renders only when the open/closed boolean flips (not per frame).
 */
export function useKeyboardOpen(enabled = true): boolean {
  const controller = useRootContext();
  const store = useMemo(() => {
    if (!enabled) return NOOP_KEYBOARD_OPEN_STORE;
    return {
      getSnapshot: () => controller.keyboardInset > 0,
      subscribe: (onChange: () => void) => {
        let lastOpen = controller.keyboardInset > 0;
        const subscription = controller.addOnKeyboardInsetChangedListener((inset) => {
          const nextOpen = inset > 0;
          if (nextOpen === lastOpen) return;
          lastOpen = nextOpen;
          onChange();
        });
        return () => {
          subscription.remove();
        };
      },
    };
  }, [controller, enabled]);
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}
