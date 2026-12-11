import { lazy, Suspense, useState } from "react";
import { usePreviewPanelInlineSize } from "../../hooks/usePreviewPanelInlineSize";
import type { RightPanelTabsProps } from "../RightPanelTabs";

const LazyRightPanelSheet = lazy(() =>
  import("../RightPanelSheet").then((module) => ({ default: module.RightPanelSheet })),
);
const LazyRightPanelTabs = lazy(() =>
  import("../RightPanelTabs").then((module) => ({ default: module.RightPanelTabs })),
);

type ChatRightPanelProps = Omit<RightPanelTabsProps, "mode" | "inlineSize" | "maximized"> & {
  readonly sheet: boolean;
  readonly maximized: boolean;
  readonly workspaceLayoutElement: HTMLElement | null;
  readonly widthStorageKey: string;
  readonly sheetAnimationDurationMs: number;
  readonly onCloseSheet: () => void;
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
    maximized,
    layoutControls,
    ...tabs
  } = props;
  const inlineSize = usePreviewPanelInlineSize({
    container: workspaceLayoutElement,
    widthStorageKey,
  });
  const shouldMount = tabs.open === true || tabs.surfaces.length > 0;
  const [hasMounted, setHasMounted] = useState(shouldMount);
  if (shouldMount && !hasMounted) setHasMounted(true);
  if (!hasMounted) return null;

  if (!sheet) {
    return (
      <Suspense fallback={null}>
        <LazyRightPanelTabs {...tabs} mode="inline" maximized={maximized} inlineSize={inlineSize} />
      </Suspense>
    );
  }
  return (
    <Suspense fallback={null}>
      <LazyRightPanelSheet
        animationDurationMs={sheetAnimationDurationMs}
        open={tabs.open === true}
        onClose={onCloseSheet}
      >
        <LazyRightPanelTabs
          {...tabs}
          mode="sheet"
          inlineSize={inlineSize}
          layoutControls={layoutControls}
        />
      </LazyRightPanelSheet>
    </Suspense>
  );
}
