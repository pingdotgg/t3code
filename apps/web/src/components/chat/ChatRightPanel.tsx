import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { useGT } from "gt-react";
import { Columns2 } from "lucide-react";
import { cloneElement, isValidElement, type ReactElement, type ReactNode } from "react";

import type { RightPanelSurface } from "../../rightPanelStore";
import { useRightPanelStore } from "../../rightPanelStore";
import { usePreviewPanelInlineSize } from "../../hooks/usePreviewPanelInlineSize";
import { Button } from "../ui/button";
import { PreviewPanelShell } from "../preview/PreviewPanelShell";
import { RightPanelSheet } from "../RightPanelSheet";
import { RightPanelTabs, type RightPanelTabsProps } from "../RightPanelTabs";
import { RightPanelSplitView } from "../rightPanel/split/RightPanelSplitView";

type ChatRightPanelProps = Omit<RightPanelTabsProps, "mode" | "inlineSize" | "maximized"> & {
  readonly sheet: boolean;
  readonly maximized: boolean;
  readonly workspaceLayoutElement: HTMLElement | null;
  readonly widthStorageKey: string;
  readonly sheetAnimationDurationMs: number;
  readonly onCloseSheet: () => void;
};

type SurfaceContentProps = {
  readonly surface: RightPanelSurface | null;
  readonly activeSurfaceId: string | null;
};

/** The host builds content only for the primary surface; the second pane needs its own. */
function surfaceContentFor(
  content: ReactNode,
  surface: RightPanelSurface | undefined,
  activeSurfaceId: string | null,
): ReactNode {
  if (surface === undefined || !isValidElement(content)) return content;
  return cloneElement(content as ReactElement<SurfaceContentProps>, {
    surface,
    activeSurfaceId,
  });
}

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
  const gt = useGT();
  const inlineSize = usePreviewPanelInlineSize({
    container: workspaceLayoutElement,
    widthStorageKey,
  });

  const threadKey = props.selectionScope ?? null;
  const threadRef = threadKey === null ? null : parseScopedThreadKey(threadKey);
  const split = useRightPanelStore((state) =>
    threadKey === null ? undefined : state.byThreadKey[threadKey]?.split,
  );
  const canSplit = !sheet && threadRef !== null && props.surfaces.length > 0;
  const splitEnabled = canSplit && split !== undefined;

  const splitToggle = canSplit ? (
    <Button
      type="button"
      aria-label={split === undefined ? gt`Split right panel` : gt`Merge right panel`}
      aria-pressed={split !== undefined}
      title={split === undefined ? gt`Split right panel` : gt`Merge right panel`}
      onClick={() => {
        if (threadRef === null) return;
        useRightPanelStore.getState().setRightPanelSplitEnabled(threadRef, split === undefined);
      }}
      size="icon-xs"
      variant="ghost-muted"
    >
      <Columns2 className="size-3.5" />
    </Button>
  ) : null;
  const panelLayoutControls =
    splitToggle === null ? layoutControls : (
      <div className="flex items-center gap-1">
        {splitToggle}
        {layoutControls}
      </div>
    );

  if (!splitEnabled || split === undefined) {
    if (!sheet) {
      return (
        <RightPanelTabs
          {...tabs}
          mode="inline"
          maximized={maximized}
          inlineSize={inlineSize}
          layoutControls={panelLayoutControls}
        />
      );
    }
    return (
      <RightPanelSheet
        animationDurationMs={sheetAnimationDurationMs}
        open={tabs.open === true}
        onClose={onCloseSheet}
      >
        <RightPanelTabs
          {...tabs}
          mode="sheet"
          inlineSize={inlineSize}
          layoutControls={layoutControls}
        />
      </RightPanelSheet>
    );
  }

  const primaryId = props.activeSurfaceId;
  const secondaryId = split.secondaryActiveSurfaceId;
  const primarySurface = props.surfaces.find((surface) => surface.id === primaryId);
  const secondarySurface = props.surfaces.find((surface) => surface.id === secondaryId);
  const { ref: _primaryOnlyRef, ...paneTabs } = tabs;

  const pane = (side: "primary" | "secondary") => {
    const activeSurfaceId = side === "primary" ? primaryId : secondaryId;
    return (
      <RightPanelTabs
        {...(side === "primary" ? tabs : paneTabs)}
        mode="embedded"
        maximized={false}
        activeSurfaceId={activeSurfaceId}
        onActivate={
          side === "primary"
            ? props.onActivate
            : (surface) => {
                if (threadRef === null) return;
                useRightPanelStore
                  .getState()
                  .activateSurfaceInPane(threadRef, "secondary", surface.id);
              }
        }
      >
        {surfaceContentFor(
          props.children,
          side === "primary" ? primarySurface : secondarySurface,
          activeSurfaceId,
        )}
      </RightPanelTabs>
    );
  };

  return (
    <PreviewPanelShell
      mode="inline"
      maximized={maximized}
      {...(tabs.open !== undefined ? { open: tabs.open } : {})}
      inlineSize={inlineSize}
    >
      <div
        className="flex h-7 min-h-7 shrink-0 items-center justify-end gap-1 px-2"
        data-right-panel-split-header
      >
        {panelLayoutControls}
      </div>
      <div className="min-h-0 flex-1">
        <RightPanelSplitView
          storageKey={`t3code:right-panel-split:${threadKey ?? "default"}`}
          left={pane("primary")}
          right={pane("secondary")}
          leftLabel={gt`Primary`}
          rightLabel={gt`Secondary`}
          collapsed={split.collapsed}
          onCollapsedChange={(collapsed) => {
            if (threadRef === null) return;
            useRightPanelStore.getState().setRightPanelSplitCollapsed(threadRef, collapsed);
          }}
        />
      </div>
    </PreviewPanelShell>
  );
}
