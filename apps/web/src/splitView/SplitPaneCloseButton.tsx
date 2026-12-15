import { XIcon } from "lucide-react";
import { useGT } from "gt-react";
import { use } from "react";

import { Button } from "../components/ui/button";
import { SplitPaneContext } from "./splitPaneContext";

export function SplitPaneCloseButton() {
  const gt = useGT();
  const pane = use(SplitPaneContext);
  if (!pane?.active) return null;
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      className="ml-1 shrink-0 [-webkit-app-region:no-drag]"
      aria-label={gt`Close pane`}
      onClick={pane.onClose}
    >
      <XIcon />
    </Button>
  );
}
