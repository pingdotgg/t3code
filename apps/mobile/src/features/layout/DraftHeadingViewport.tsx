import { useState, type ReactNode } from "react";
import { View } from "react-native";

import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { NativeScrollEdgeEffectsContext } from "../../native/NativeScrollViewMarker";
import { draftHeadingLayout } from "./draft-heading-layout";

const HEADING_BOTTOM_PADDING = 24;

// Below this (keyboard up on iPad, phone landscape) the hero cannot fit above the composer,
// so the project and environment pickers move into the composer controls instead.
export function hasRoomForDraftHeading(viewportHeight: number) {
  return viewportHeight >= 380;
}

export function DraftHeadingViewport({
  headerInset,
  bottomInset,
  viewportHeight,
  availableHeight,
  children,
}: {
  headerInset: number;
  bottomInset: number;
  viewportHeight: number;
  availableHeight: number;
  children: ReactNode;
}) {
  const [headingHeight, setHeadingHeight] = useState(0);
  if (!hasRoomForDraftHeading(viewportHeight)) return null;

  const { paddingTop, keyboardDismissMode, useSpacers } = draftHeadingLayout(
    headerInset,
    viewportHeight,
    availableHeight - headingHeight - HEADING_BOTTOM_PADDING,
  );

  return (
    <NativeScrollEdgeEffectsContext
      value={{ top: "hidden", bottom: "hidden", left: "hidden", right: "hidden" }}
    >
      <View
        collapsable={false}
        style={{
          position: "absolute",
          top: headerInset,
          bottom: bottomInset,
          left: 0,
          right: 0,
          overflow: "hidden",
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
              onLayout={(event) => setHeadingHeight(event.nativeEvent.layout.height)}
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
