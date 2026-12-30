import type { ReactNode, RefObject } from "react";
import { createContext, useContext, useRef, useState } from "react";
import { View, type ViewInstance } from "react-native";
import type { SharedValue } from "react-native-reanimated";

type ComposerPopoverHostValue = {
  readonly hostRef: RefObject<ViewInstance | null>;
  readonly setContent: (content: ReactNode) => void;
  readonly layoutKey: string;
  readonly popoverHeight: SharedValue<number>;
};

const ComposerPopoverHostContext = createContext<ComposerPopoverHostValue | null>(null);

export function useComposerPopoverHost() {
  return useContext(ComposerPopoverHostContext);
}

/** Mount inside KeyboardStickyView for Android gestures. Hide explicitly because portal content outlives its subtree. */
export function ComposerPopoverHost(props: {
  readonly hidden: boolean;
  readonly inFlow?: boolean;
  /** How far an in-flow host reaches above its children, for popovers to receive gestures there. */
  readonly roomAbove?: number;
  readonly popoverHeight: SharedValue<number>;
  readonly children: ReactNode;
}) {
  const hostRef = useRef<ViewInstance>(null);
  const [content, setContent] = useState<ReactNode>(null);
  const roomAbove = props.roomAbove ?? 0;
  // Anchors measure themselves again when this changes. An in-flow host grows with its children,
  // which keep their place in it, so its own height is left out.
  const [layoutKey, setLayoutKey] = useState("");
  const value = { hostRef, setContent, layoutKey, popoverHeight: props.popoverHeight };

  return (
    <ComposerPopoverHostContext.Provider value={value}>
      <View
        ref={hostRef}
        collapsable={false}
        pointerEvents="box-none"
        className={props.inFlow ? undefined : "absolute inset-0"}
        style={props.inFlow ? { paddingTop: roomAbove } : undefined}
        onLayout={
          props.hidden
            ? undefined
            : ({ nativeEvent: { layout } }) =>
                setLayoutKey(`${layout.width}:${props.inFlow ? roomAbove : layout.height}`)
        }
      >
        {props.children}
        {props.hidden ? null : content}
      </View>
    </ComposerPopoverHostContext.Provider>
  );
}
