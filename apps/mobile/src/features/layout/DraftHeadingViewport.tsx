import type { ReactNode } from "react";
import { Platform, useWindowDimensions, View } from "react-native";

import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { NativeScrollEdgeEffectsContext } from "../../native/NativeScrollViewMarker";
import { draftHeadingLayout } from "./draft-heading-layout";

const HEADING_BOTTOM_PADDING = 24;

export function useDraftCheckoutLabelIsCompact() {
  const { fontScale } = useWindowDimensions();
  return Platform.OS === "ios" && fontScale >= 1.5;
}

export function DraftHeadingViewport({
  headerInset,
  bottomInset,
  viewportHeight,
  availableHeight,
  visible,
  headingHeight,
  onHeightChange,
  children,
}: {
  headerInset: number;
  bottomInset: number;
  viewportHeight: number;
  availableHeight: number;
  visible: boolean;
  headingHeight: number | null;
  onHeightChange: (height: number) => void;
  children: ReactNode;
}) {
  const { paddingTop, keyboardDismissMode, useSpacers } = draftHeadingLayout(
    headerInset,
    viewportHeight,
    availableHeight - (headingHeight ?? 0) - HEADING_BOTTOM_PADDING,
  );

  if (useSpacers && !visible) return null;

  return (
    <NativeScrollEdgeEffectsContext
      value={{ top: "hidden", bottom: "hidden", left: "hidden", right: "hidden" }}
    >
      <View
        accessibilityElementsHidden={!visible}
        importantForAccessibility={visible ? "auto" : "no-hide-descendants"}
        pointerEvents={visible ? "auto" : "none"}
        collapsable={false}
        style={{
          position: "absolute",
          top: headerInset,
          bottom: bottomInset,
          left: 0,
          right: 0,
          overflow: "hidden",
          opacity: visible ? 1 : 0,
        }}
      >
        <ScreenScrollView
          alwaysBounceVertical={false}
          className="flex-1"
          contentInsetAdjustmentBehavior="never"
          contentContainerClassName="grow items-center"
          contentContainerStyle={{ paddingTop, paddingBottom: HEADING_BOTTOM_PADDING }}
          keyboardDismissMode={keyboardDismissMode}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          style={{ flex: 1 }}
          testID="new-task-hero-scroll"
        >
          {useSpacers ? <View style={{ flexGrow: 1 }} /> : null}
          {useSpacers ? (
            children
          ) : (
            <View
              className="self-stretch items-center"
              onLayout={(event) => onHeightChange(event.nativeEvent.layout.height)}
            >
              {children}
            </View>
          )}
          {useSpacers ? <View style={{ flexGrow: 2 }} /> : null}
        </ScreenScrollView>
      </View>
    </NativeScrollEdgeEffectsContext>
  );
}
