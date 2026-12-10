import { useGT } from "gt-react";

import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { useSavedThreadCost } from "../chat/threadCostStore";
import { formatUsd } from "../chat/ThreadDetailsTotals.logic";

/** The thread's last known spend, remembered from when it was open. Hidden until there is one. */
export function SidebarThreadCost({ threadKey }: { readonly threadKey: string }) {
  const gt = useGT();
  const saved = useSavedThreadCost(threadKey);
  if (saved === null || saved.usd <= 0) return null;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span className="mr-1.5 inline-flex shrink-0 items-center rounded-full bg-foreground/[0.06] px-1.5 py-0.5 text-2xs leading-none font-medium text-muted-foreground tabular-nums dark:bg-foreground/[0.08]" />
        }
      >
        {formatUsd(saved.usd)}
      </TooltipTrigger>
      <TooltipPopup>
        {saved.approx ? gt`Estimated spend (partial)` : gt`Estimated spend`}
      </TooltipPopup>
    </Tooltip>
  );
}
