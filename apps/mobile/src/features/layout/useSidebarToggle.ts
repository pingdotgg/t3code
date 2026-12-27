import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react-native";

import { createSidebarAttentionAtom, noAttentionAtom } from "../../state/mobileActivity";
import { environmentThreadShells } from "../../state/threads";
import { usePaneRole } from "../../components/ui/Pane";
import { useAdaptiveWorkspaceLayout, useWorkspacePaneState } from "./adaptive-workspace-context";

const attentionAtom = createSidebarAttentionAtom(environmentThreadShells);

function formatAttentionLabel(
  base: string,
  attention: { readonly total: number; readonly done: number; readonly failed: number } | null,
  gt: ReturnType<typeof useGT>,
) {
  const label = [base];
  if (attention) {
    const pending = attention.total - attention.done - attention.failed;
    if (pending) label.push(gt`Awaiting your attention: ${{ count: pending }}`);
    if (attention.done) label.push(gt`${{ count: attention.done }} finished`);
    if (attention.failed) label.push(gt`${{ count: attention.failed }} failed`);
  }
  return label.join(", ");
}

/** Attention count for compact phones where the thread list sits behind Back instead of a split sidebar. */
export function useCompactBackAttention(active: boolean) {
  const gt = useGT();
  const { layout } = useAdaptiveWorkspaceLayout();
  const enabled = active && !layout.usesSplitView;
  const attention = useAtomValue(enabled ? attentionAtom : noAttentionAtom);
  if (!enabled || !attention || attention.total <= 0) return null;
  return {
    count: attention.total,
    accessibilityLabel: formatAttentionLabel(gt`Back`, attention, gt),
  } as const;
}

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
  const maximizes = panes.primarySidebarVisible && layout.variant !== "medium";
  return {
    count: attention?.total ?? 0,
    visible: panes.primarySidebarVisible,
    accessibilityLabel: panes.primarySidebarVisible
      ? maximizes
        ? gt`Maximize content`
        : gt`Hide sidebar`
      : formatAttentionLabel(gt`Show sidebar`, attention, gt),
    icon: maximizes ? "arrow.up.left.and.arrow.down.right" : "sidebar.left",
    onPress: togglePrimarySidebar,
  } as const;
}
