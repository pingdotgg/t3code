import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react-native";

import { createSidebarAttentionAtom, noAttentionAtom } from "../../state/mobileActivity";
import { environmentThreadShells } from "../../state/threads";
import { usePaneRole } from "../../components/ui/Pane";
import { useAdaptiveWorkspaceLayout, useWorkspacePaneState } from "./adaptive-workspace-context";

const attentionAtom = createSidebarAttentionAtom(environmentThreadShells);

/** The content pane's sidebar button, or null where there's no sidebar beside it to toggle. */
export function useSidebarToggle() {
  const gt = useGT();
  const role = usePaneRole();
  const { layout, togglePrimarySidebar } = useAdaptiveWorkspaceLayout();
  const { panes, sidebarToggleable } = useWorkspacePaneState();
  const enabled = role === "content" && sidebarToggleable;
  const attention = useAtomValue(
    enabled && !panes.primarySidebarVisible ? attentionAtom : noAttentionAtom,
  );
  if (!enabled) return null;
  const label = [gt`Show sidebar`];
  if (attention) {
    const pending = attention.total - attention.done - attention.failed;
    if (pending) label.push(gt`Awaiting your attention: ${{ count: pending }}`);
    if (attention.done) label.push(gt`${{ count: attention.done }} finished`);
    if (attention.failed) label.push(gt`${{ count: attention.failed }} failed`);
  }
  const maximizes = panes.primarySidebarVisible && layout.variant !== "medium";
  return {
    count: attention?.total ?? 0,
    visible: panes.primarySidebarVisible,
    accessibilityLabel: panes.primarySidebarVisible
      ? maximizes
        ? gt`Maximize content`
        : gt`Hide sidebar`
      : label.join(", "),
    icon: maximizes ? "arrow.up.left.and.arrow.down.right" : "sidebar.left",
    onPress: togglePrimarySidebar,
  } as const;
}
