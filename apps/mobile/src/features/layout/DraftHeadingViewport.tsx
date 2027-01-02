import { useRef, type ReactNode } from "react";
import { View } from "react-native";

import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { NativeScrollEdgeEffectsContext } from "../../native/NativeScrollViewMarker";
import type { draftHeadingLayout } from "./draft-heading-layout";

/** Stays mounted while it does not fit, so the heading is measured again when the text size changes. */
export function DraftHeadingViewport(props: {
  readonly headerInset: number;
  readonly layout: ReturnType<typeof draftHeadingLayout>;
  readonly keyboardDismissMode: "interactive" | "on-drag";
  /** Null while the heading has room, so that opening with room for it renders nothing again. */
  readonly onHeadingHeightChange: (height: number | null) => void;
  readonly children: ReactNode;
}) {
  const { isTall, isVisible, roomyHeight, bottomInset, paddingTop, paddingBottom } = props.layout;
  const headingHeight = useRef(0);
  const reportHeight = () =>
    props.onHeadingHeightChange(headingHeight.current > roomyHeight ? headingHeight.current : null);
  if (!isTall) return null;
  // The nested scroll view does not receive UIKit's automatic navigation inset in split columns.
  return (
    <NativeScrollEdgeEffectsContext
      value={{ top: "hidden", bottom: "hidden", left: "hidden", right: "hidden" }}
    >
      <View
        accessibilityElementsHidden={!isVisible}
        importantForAccessibility={isVisible ? "auto" : "no-hide-descendants"}
        pointerEvents={isVisible ? "auto" : "none"}
        collapsable={false}
        onLayout={reportHeight}
        style={{
          position: "absolute",
          top: props.headerInset,
          bottom: bottomInset,
          left: 0,
          right: 0,
          overflow: "hidden",
          opacity: isVisible ? 1 : 0,
        }}
      >
        <ScreenScrollView
          alwaysBounceVertical={false}
          className="flex-1"
          contentInsetAdjustmentBehavior="never"
          contentContainerClassName="grow items-center"
          contentContainerStyle={{ paddingTop, paddingBottom }}
          keyboardDismissMode={props.keyboardDismissMode}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          style={{ flex: 1 }}
          testID="new-task-hero-scroll"
        >
          <View style={{ flexGrow: 1 }} />
          <View
            className="items-center self-stretch"
            onLayout={(event) => {
              headingHeight.current = event.nativeEvent.layout.height;
              reportHeight();
            }}
          >
            {props.children}
          </View>
          <View style={{ flexGrow: 2 }} />
        </ScreenScrollView>
      </View>
    </NativeScrollEdgeEffectsContext>
  );
}
