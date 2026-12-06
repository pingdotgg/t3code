import { AlignLeftIcon } from "lucide-react";
import { memo } from "react";

import {
  selectCodeshapeEnabled,
  useCodeshapeStore,
  type CodeshapeScope,
} from "~/state/codeshapeStore";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export const CodeshapeToggleButton = memo(function CodeshapeToggleButton({
  scope,
  className,
}: {
  readonly scope: CodeshapeScope;
  readonly className?: string;
}) {
  const enabled = useCodeshapeStore((state) => selectCodeshapeEnabled(state, scope));
  const toggle = useCodeshapeStore((state) => state.toggle);
  const labelPrefix = scope === "markdown" ? "Codeshape markdown" : "Codeshape chat";

  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          variant={enabled ? "secondary" : "ghost"}
          size="icon-xs"
          aria-label={enabled ? `Disable ${labelPrefix.toLowerCase()}` : `Enable ${labelPrefix.toLowerCase()}`}
          aria-pressed={enabled}
          data-codeshape-toggle={scope}
          onClick={() => toggle(scope)}
          className={cn(
            "shrink-0 [-webkit-app-region:no-drag]",
            enabled ? "text-foreground" : "text-muted-foreground hover:text-foreground",
            className,
          )}
        />
      }
      label={enabled ? `${labelPrefix}: On` : `${labelPrefix}: Off`}
    >
      <AlignLeftIcon className="size-3.5" aria-hidden />
    </SharedTooltipTrigger>
  );
});
