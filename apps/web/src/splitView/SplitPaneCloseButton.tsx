import { XIcon } from "lucide-react";
import { useGT } from "gt-react";
import { use } from "react";

import { Button } from "../components/ui/button";
import { SplitPaneContext } from "./splitPaneContext";

export function SplitPaneCloseButton({ always = false }: { always?: boolean }) {
  const gt = useGT();
  const pane = use(SplitPaneContext);
  if (!pane || (!pane.active && !always)) return null;
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      className="ml-1 shrink-0 [-webkit-app-region:no-drag]"
      data-split-chrome
      aria-label={gt`Close pane`}
      onClick={pane.onClose}
    >
      <XIcon />
    </Button>
  );
}

/** For pane states without a chat header (empty, loading, failed, unreachable). */
export function SplitPaneFallbackClose() {
  return (
    <div className="absolute top-3 right-3 z-10">
      <SplitPaneCloseButton always />
    </div>
  );
}
