import { useGT } from "gt-react";
import { XIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import { paneCurrentTarget, type WorkspacePane } from "../../splitViewStore";
import { PaneTargetIcon, usePaneTargetTitle } from "./paneDisplay";
import { SplitViewButton } from "./SplitViewButton";

/**
 * Compact 36px Pane Switcher Strip rendered at intermediate viewport widths (768-1023px)
 * when > 1 split pane is open, preserving the split set while keeping the active pane >= 420px.
 */
export function PaneSwitcherStrip({
  panes,
  focusedPaneId,
  onFocusPane,
  onClosePane,
}: {
  readonly panes: ReadonlyArray<WorkspacePane>;
  readonly focusedPaneId: string;
  readonly onFocusPane: (paneId: string) => void;
  readonly onClosePane: (paneId: string) => void;
}) {
  const gt = useGT();
  if (panes.length <= 1) return null;

  return (
    <div
      data-pane-switcher-strip=""
      className="flex h-9 shrink-0 items-center gap-1 border-b border-border/60 bg-background px-2"
    >
      <div
        role="tablist"
        aria-label={gt`Open split panes`}
        className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
      >
        {panes.map((pane) => (
          <PaneSwitcherTab
            key={pane.id}
            pane={pane}
            isFocused={pane.id === focusedPaneId}
            onFocus={() => onFocusPane(pane.id)}
            onClose={() => onClosePane(pane.id)}
          />
        ))}
      </div>
      <SplitViewButton anchorPaneId={focusedPaneId} allowIntermediate />
    </div>
  );
}

function PaneSwitcherTab({
  pane,
  isFocused,
  onFocus,
  onClose,
}: {
  readonly pane: WorkspacePane;
  readonly isFocused: boolean;
  readonly onFocus: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const target = paneCurrentTarget(pane);
  const title = usePaneTargetTitle(target ?? { kind: "settings", section: "general" });
  if (target === null) return null;

  return (
    <div
      role="presentation"
      className={cn(
        "flex h-7 max-w-48 shrink-0 items-center gap-1 rounded-md border px-2 text-xs transition-colors",
        isFocused
          ? "border-ring/60 bg-sidebar-row-selected font-medium text-foreground"
          : "border-transparent bg-muted/40 text-muted-foreground hover:bg-muted/70 hover:text-foreground",
      )}
    >
      <button
        type="button"
        role="tab"
        aria-selected={isFocused}
        onClick={onFocus}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left outline-none focus-visible:underline"
      >
        <PaneTargetIcon target={target} className="size-3.5 shrink-0" />
        <span className="truncate">{title}</span>
      </button>
      <button
        type="button"
        aria-label={gt`Close ${{ title }}`}
        onClick={onClose}
        className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground hover:bg-background/80 hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
      >
        <XIcon className="size-3" />
      </button>
    </div>
  );
}
