import { usePreviewPanelInlineSize } from "../../hooks/usePreviewPanelInlineSize";
import {
  RightPanelSplitView,
  type RightPanelSplitViewProps,
} from "../../fork/rightPanelSplit/RightPanelSplitView";
import { RightPanelSheet } from "../RightPanelSheet";
import { useRightPanelEdgeCollapse } from "../../fork/rightPanelEdgeCollapse/useRightPanelEdgeCollapse";

type ChatRightPanelProps = Omit<
  RightPanelSplitViewProps,
  "mode" | "inlineSize" | "maximized" | "surfaceHidden"
> & {
  readonly sheet: boolean;
  readonly maximized: boolean;
  readonly workspaceLayoutElement: HTMLElement | null;
  readonly widthStorageKey: string;
  readonly sheetAnimationDurationMs: number;
  readonly onCloseSheet: () => void;
  readonly onMaximizePanel: () => void;
};

/**
 * The right panel, inline beside the chat column or as a sheet on narrow
 * layouts. Its width follows a resize drag every frame, so the width state
 * lives here rather than in ChatView.
 */
export function ChatRightPanel(props: ChatRightPanelProps) {
  const {
    sheet,
    workspaceLayoutElement,
    widthStorageKey,
    sheetAnimationDurationMs,
    onCloseSheet,
    onMaximizePanel,
    maximized,
    layoutControls,
    ...tabs
  } = props;
  const { inlineSize, surfaceHidden } = useRightPanelEdgeCollapse({
    inlineSize: usePreviewPanelInlineSize({ container: workspaceLayoutElement, widthStorageKey }),
    container: workspaceLayoutElement,
    widthStorageKey,
    enabled: !sheet && tabs.open === true && !maximized,
    onClosePanel: onCloseSheet,
    onMaximizePanel,
  });
  if (!sheet) {
    return (
      <RightPanelSplitView
        {...tabs}
        mode="inline"
        maximized={maximized}
        inlineSize={inlineSize}
        surfaceHidden={surfaceHidden}
      />
    );
  }
  return (
    <RightPanelSheet
      animationDurationMs={sheetAnimationDurationMs}
      open={tabs.open === true}
      onClose={onCloseSheet}
    >
      <RightPanelSplitView
        {...tabs}
        mode="sheet"
        inlineSize={inlineSize}
        layoutControls={layoutControls}
      />
    </RightPanelSheet>
  );
}
