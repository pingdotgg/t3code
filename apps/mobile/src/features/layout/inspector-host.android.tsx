import { useGT } from "gt-react-native";
import { View } from "react-native";

import { RenderErrorBoundary, RenderFailureView } from "../../components/RenderErrorBoundary";
import { PaneContext } from "../../components/ui/Pane";
import {
  WorkspaceSlotOptionsContext,
  WorkspaceSlotOptionsWriterContext,
} from "../../native/v5-workspace-context";
import { InspectorCloseContext, useInspectorBarSlot } from "./inspector-bar-store";
import {
  useMountedInspectorPanes,
  type InspectorContent,
  type InspectorPane,
} from "./inspector-panes";

// AppBar draws the bar inline on Android; the slot keeps a pane's options off the thread's route.
function PaneContent(props: {
  readonly pane: InspectorPane;
  readonly resetKeys: ReadonlyArray<unknown> | undefined;
}) {
  const gt = useGT();
  const { slot } = useInspectorBarSlot();
  return (
    <WorkspaceSlotOptionsWriterContext value={slot.set}>
      <WorkspaceSlotOptionsContext value={slot}>
        <RenderErrorBoundary
          resetKeys={props.resetKeys}
          renderFallback={(fallback) => (
            <RenderFailureView {...fallback} title={gt("The inspector couldn't be displayed")} />
          )}
        >
          {props.pane.render()}
        </RenderErrorBoundary>
      </WorkspaceSlotOptionsContext>
    </WorkspaceSlotOptionsWriterContext>
  );
}

/** The inspector's panes, stacked in place: Android draws no native chrome a hidden pane could leave. */
export function InspectorPanes(props: {
  readonly content: InspectorContent | undefined;
  readonly visible?: boolean;
  readonly onClose: () => void;
}) {
  const panes = useMountedInspectorPanes(props.content, { visible: props.visible });
  return (
    <InspectorCloseContext value={props.onClose}>
      <PaneContext value="inspector">
        <View className="flex-1">
          {panes.map((pane) => {
            const visible = pane.key === props.content?.active;
            return (
              <View
                key={pane.key}
                accessibilityElementsHidden={!visible}
                focusable={visible}
                importantForAccessibility={visible ? "auto" : "no-hide-descendants"}
                pointerEvents={visible ? "auto" : "none"}
                style={{
                  position: "absolute",
                  inset: 0,
                  opacity: visible ? 1 : 0,
                  // A lower zIndex puts the visible pane first in native order, where Material finds its scroll view.
                  zIndex: visible ? 0 : 1,
                }}
              >
                <PaneContent pane={pane} resetKeys={props.content?.resetKeys} />
              </View>
            );
          })}
        </View>
      </PaneContext>
    </InspectorCloseContext>
  );
}
