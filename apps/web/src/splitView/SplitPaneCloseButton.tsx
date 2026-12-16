import { XIcon } from "lucide-react";
import { useGT } from "gt-react";
import { use } from "react";

import { Button } from "../components/ui/button";
import { cn } from "../lib/utils";
import { SplitPaneContext } from "./splitPaneContext";

/**
 * Every split pane's close button, in the pane's top right corner. The pane's `contain:layout`
 * anchors `fixed` to the pane; the titlebar controls make room for it (`WorkspaceTitlebarControls`).
 */
export function SplitPaneCloseButton() {
  const gt = useGT();
  const pane = use(SplitPaneContext);
  if (!pane) return null;
  return (
    <>
      {/* Keeps header text clear of the button, which no longer takes room in the flow. */}
      <span aria-hidden className="w-10 shrink-0 sm:w-9" />
      <span
        className={cn(
          "fixed top-[var(--workspace-controls-top)] right-3 z-50 flex h-[var(--workspace-topbar-height)] items-center [-webkit-app-region:no-drag]",
          pane.reserveTitleBarControlInset && "wco:right-(--workspace-native-controls-inset)",
        )}
      >
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={gt`Close pane`}
          data-split-pane-close
          onClick={pane.onClose}
        >
          <XIcon className="size-5" />
        </Button>
      </span>
    </>
  );
}

/** For pane states without a chat header (empty, loading, failed, unreachable). */
export function SplitPaneFallbackClose() {
  return <SplitPaneCloseButton />;
}
