import { Tooltip, TooltipTrigger, TooltipPopup } from "~/components/ui/tooltip";
import type { PullRequestStack } from "@t3tools/contracts";
import { useMessages } from "gt-react";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { resolvePullRequestState } from "./pullRequestPresentation";

export function PullRequestStackLayerContent({
  layer,
  compact = false,
}: {
  layer: PullRequestStack["layers"][number];
  compact?: boolean;
}) {
  const messages = useMessages();
  const state = resolvePullRequestState(
    {
      state: layer.state,
      isDraft: layer.isDraft ?? false,
    },
    messages,
  );
  return (
    <>
      <state.Icon aria-hidden className={cn("size-4 shrink-0", state.toneClassName)} />
      <span className="min-w-0 flex-1">
        <span className="block truncate" dir={layer.title ? textDirection(layer.title) : undefined}>
          {layer.title || layer.headBranch}
        </span>
        <span className="block truncate text-xs font-normal text-muted-foreground">
          <Tooltip>
            <TooltipTrigger render={<span tabIndex={0} />}>#{layer.number}</TooltipTrigger>
            <TooltipPopup>
              <span className="grid gap-1">
                <span>{state.label}</span>
                <span>{compact ? null : layer.headBranch}</span>
              </span>
            </TooltipPopup>
          </Tooltip>
        </span>
      </span>
    </>
  );
}
