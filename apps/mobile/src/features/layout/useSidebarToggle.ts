import { useGT } from "gt-react-native";

import { usePaneRole } from "../../components/ui/Pane";
import { useAdaptiveWorkspaceLayout, useWorkspacePaneState } from "./adaptive-workspace-context";

/** The content pane's sidebar button, or null where there's no sidebar beside it to toggle. */
export function useSidebarToggle() {
  const gt = useGT();
  const role = usePaneRole();
  const { layout, togglePrimarySidebar } = useAdaptiveWorkspaceLayout();
  const { panes, sidebarToggleable } = useWorkspacePaneState();
  if (role !== "content" || !sidebarToggleable) return null;
  // The carousel's sidebar end gives way to the inspector rather than maximizing the page.
  const maximizes =
    panes.primarySidebarVisible && layout.variant !== "medium" && panes.carousel === "none";
  return {
    visible: panes.primarySidebarVisible,
    accessibilityLabel: panes.primarySidebarVisible
      ? maximizes
        ? gt("Maximize content")
        : gt("Hide sidebar")
      : gt("Show sidebar"),
    icon: maximizes ? "arrow.up.left.and.arrow.down.right" : "sidebar.left",
    onPress: togglePrimarySidebar,
  } as const;
}
