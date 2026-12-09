import { useGT } from "gt-react";
import { AlignLeftIcon } from "lucide-react";
import { memo } from "react";

import {
  selectCodeshapeEnabled,
  useCodeshapeStore,
  type CodeshapeScope,
} from "~/state/codeshapeStore";
import { cn } from "~/lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Toggle } from "../ui/toggle";

export const CodeshapeToggleButton = memo(function CodeshapeToggleButton({
  scope,
  className,
}: {
  readonly scope: CodeshapeScope;
  readonly className?: string;
}) {
  const gt = useGT();
  const enabled = useCodeshapeStore((state) => selectCodeshapeEnabled(state, scope));
  const toggle = useCodeshapeStore((state) => state.toggle);
  const label = scope === "markdown" ? gt`Codeshape markdown` : gt`Codeshape chat`;

  return (
    <SharedTooltipTrigger
      render={
        <Toggle
          variant="ghost"
          size="sm"
          pressed={enabled}
          onPressedChange={() => toggle(scope)}
          aria-label={label}
          data-codeshape-toggle={scope}
          className={cn("shrink-0 [-webkit-app-region:no-drag]", className)}
        />
      }
      label={label}
    >
      <AlignLeftIcon className="size-4" aria-hidden />
    </SharedTooltipTrigger>
  );
});
