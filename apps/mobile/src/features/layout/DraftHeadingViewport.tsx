import type { ReactNode } from "react";
import { View } from "react-native";

import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { NativeScrollEdgeEffectsContext } from "../../native/NativeScrollViewMarker";
import { draftHeadingLayout } from "./draft-heading-layout";

export function hasRoomForDraftHeading(viewportHeight: number) {
  return viewportHeight >= 380;
}

export function DraftHeadingViewport({
  headerInset,
  bottomInset,
  viewportHeight,
  children,
}: {
  headerInset: number;
  bottomInset: number;
  viewportHeight: number;
  children: ReactNode;
}) {
  if (!hasRoomForDraftHeading(viewportHeight)) return null;

  const { paddingTop, keyboardDismissMode, useSpacers } = draftHeadingLayout(
    headerInset,
    viewportHeight,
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
          contentContainerStyle={{ paddingTop, paddingBottom: 24 }}
          keyboardDismissMode={keyboardDismissMode}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          style={{ flex: 1 }}
          testID="new-task-hero-scroll"
        >
          {useSpacers ? <View style={{ flexGrow: 1 }} /> : null}
          {children}
          {useSpacers ? <View style={{ flexGrow: 2 }} /> : null}
        </ScreenScrollView>
      </View>
    </NativeScrollEdgeEffectsContext>
  );
}
