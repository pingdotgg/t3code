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
  const markdown = scope === "markdown";
  const ariaLabel = enabled
    ? markdown
      ? gt`Disable codeshape markdown`
      : gt`Disable codeshape chat`
    : markdown
      ? gt`Enable codeshape markdown`
      : gt`Enable codeshape chat`;
  const tooltip = enabled
    ? markdown
      ? gt`Codeshape markdown: On`
      : gt`Codeshape chat: On`
    : markdown
      ? gt`Codeshape markdown: Off`
      : gt`Codeshape chat: Off`;

  return (
    <SharedTooltipTrigger
      render={
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          aria-label={ariaLabel}
          data-codeshape-toggle={scope}
          onClick={() => toggle(scope)}
          className={cn(
            "flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-full border px-1.5 outline-none transition-colors [-webkit-app-region:no-drag] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background",
            enabled
              ? "border-primary/25 bg-primary/10 text-foreground shadow-xs shadow-primary/10"
              : "border-border/60 bg-input/30 text-muted-foreground hover:border-border hover:text-foreground",
            className,
          )}
        />
      }
      label={tooltip}
    >
      <AlignLeftIcon className="size-3" aria-hidden />
      <span
        aria-hidden="true"
        className={cn(
          "relative h-3.5 w-6 rounded-full transition-colors",
          enabled ? "bg-primary" : "bg-muted-foreground/25",
        )}
      >
        <span
          className={cn(
            "absolute top-0.5 left-0.5 size-2.5 rounded-full bg-primary-foreground shadow-sm transition-transform",
            enabled && "translate-x-2.5",
          )}
        />
      </span>
    </SharedTooltipTrigger>
  );
});
