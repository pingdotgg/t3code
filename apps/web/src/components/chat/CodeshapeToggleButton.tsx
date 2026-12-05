import { AlignLeftIcon } from "lucide-react";
import { memo } from "react";

import { useCodeshapeStore } from "~/state/codeshapeStore";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export const CodeshapeToggleButton = memo(function CodeshapeToggleButton({
  className,
}: {
  readonly className?: string;
}) {
  const enabled = useCodeshapeStore((state) => state.enabled);
  const toggle = useCodeshapeStore((state) => state.toggle);

  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          variant={enabled ? "secondary" : "ghost"}
          size="icon-xs"
          aria-label={enabled ? "Disable codeshape prose" : "Enable codeshape prose"}
          aria-pressed={enabled}
          data-codeshape-toggle="true"
          onClick={toggle}
          className={cn(
            "shrink-0 [-webkit-app-region:no-drag]",
            enabled ? "text-foreground" : "text-muted-foreground hover:text-foreground",
            className,
          )}
        />
      }
      label={enabled ? "Codeshape prose: On" : "Codeshape prose: Off"}
    >
      <AlignLeftIcon className="size-3.5" aria-hidden />
    </SharedTooltipTrigger>
  );
});
