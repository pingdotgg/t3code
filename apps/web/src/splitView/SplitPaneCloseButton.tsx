import { PlusIcon, XIcon } from "lucide-react";
import { useGT } from "gt-react";
import { use } from "react";

import { Button } from "../components/ui/button";
import { cn } from "../lib/utils";
import { paneCornerButtonCount, SplitPaneContext } from "./splitPaneContext";

/**
 * Every split pane's close button, in the pane's top right corner, with the new-pane button of a
 * pop-out window beside it. The pane's `contain:layout` anchors `fixed` to the pane; the
 * titlebar controls make room for them (`WorkspaceTitlebarControls`).
 */
export function SplitPaneCloseButton() {
  const gt = useGT();
  const pane = use(SplitPaneContext);
  const count = paneCornerButtonCount(pane);
  if (!pane || count === 0) return null;
  return (
    <>
      {/* Keeps header text clear of the buttons, which no longer take room in the flow. */}
      <span aria-hidden className={cn("shrink-0", count === 2 ? "w-19 sm:w-17" : "w-10 sm:w-9")} />
      <span
        className={cn(
          "fixed top-[var(--workspace-controls-top)] right-3 z-50 flex h-[var(--workspace-topbar-height)] items-center gap-1 [-webkit-app-region:no-drag]",
          pane.reserveTitleBarControlInset && "wco:right-(--workspace-native-controls-inset)",
        )}
      >
        {pane.onAddPane ? (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={gt`New session in this window`}
            data-split-pane-close
            onClick={pane.onAddPane}
          >
            <PlusIcon className="size-5" />
          </Button>
        ) : null}
        {pane.closable === false ? null : (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={gt`Close pane`}
            data-split-pane-close
            onClick={pane.onClose}
          >
            <XIcon className="size-5" />
          </Button>
        )}
      </span>
    </>
  );
}

/** For pane states without a chat header (empty, loading, failed, unreachable). */
export function SplitPaneFallbackClose() {
  return <SplitPaneCloseButton />;
}
