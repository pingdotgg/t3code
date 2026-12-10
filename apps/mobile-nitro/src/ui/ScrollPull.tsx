import { ScrollPullView } from "app-t3uikit";
import { type ReactNode, useCallback } from "react";
import { registerView, type SharedViewProps, viewPropsSetters } from "nitro-ui-renderer";

interface NativeProps extends SharedViewProps {
  enabled?: boolean;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    ScrollPullView: { view: ScrollPullView; props: NativeProps };
  }
}

const NativeScrollPull = registerView("ScrollPullView", () => new ScrollPullView(), {
  ...viewPropsSetters,
  enabled: (view, value) => {
    view.enabled = value ?? false;
  },
});

export interface ScrollPullListener {
  readonly pull: (distance: number, dx: number, dy: number) => void;
  readonly release: (released: boolean) => void;
}

/** Reports drags past the end of the List inside it to `listener`; null reports nothing. */
export function ScrollPull(props: {
  readonly listener: ScrollPullListener | null;
  readonly children: ReactNode;
}) {
  const { listener } = props;
  const ref = useCallback(
    (view: ScrollPullView | null) => {
      if (view === null || listener === null) return;
      view.setOnPull(listener.pull);
      view.setOnPullEnd(listener.release);
      return () => {
        view.setOnPull(undefined);
        view.setOnPullEnd(undefined);
      };
    },
    [listener],
  );
  return (
    <NativeScrollPull ref={ref} enabled={listener !== null} layout={{ flex: 1 }}>
      {props.children}
    </NativeScrollPull>
  );
}
