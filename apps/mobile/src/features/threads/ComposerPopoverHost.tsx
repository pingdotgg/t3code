import type { ReactNode, RefObject } from "react";
import { createContext, useContext, useRef, useState } from "react";
import { View, type ViewInstance } from "react-native";
import type { SharedValue } from "react-native-reanimated";

type ComposerPopoverHostValue = {
  readonly hostRef: RefObject<ViewInstance | null>;
  readonly setContent: (content: ReactNode) => void;
  readonly layoutVersion: number;
  readonly roomAbove: number;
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
  const [layoutVersion, setLayoutVersion] = useState(0);
  // Anchors measure themselves again when `layoutVersion` or `roomAbove` changes.
  const value = {
    hostRef,
    setContent,
    layoutVersion,
    roomAbove,
    popoverHeight: props.popoverHeight,
  };

  return (
    <ComposerPopoverHostContext.Provider value={value}>
      <View
        ref={hostRef}
        collapsable={false}
        pointerEvents="box-none"
        className={props.inFlow ? undefined : "absolute inset-0"}
        style={props.inFlow ? { paddingTop: roomAbove } : undefined}
        // An in-flow host grows with the composer, which keeps its place in it.
        onLayout={
          props.hidden || props.inFlow
            ? undefined
            : () => setLayoutVersion((version) => version + 1)
        }
      >
        {props.children}
        {props.hidden ? null : content}
      </View>
    </ComposerPopoverHostContext.Provider>
  );
}
