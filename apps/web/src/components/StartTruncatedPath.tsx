import { cn } from "~/lib/utils";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";

export function StartTruncatedPath({
  path,
  displayPath = path,
  className,
}: {
  path: string;
  displayPath?: string;
  className?: string;
}) {
  return (
    <SharedTooltipTrigger
      render={
        <span
          className={cn(
            "min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-left",
            className,
          )}
          dir="rtl"
        />
      }
      label={path}
      variant="path"
    >
      <bdi>{displayPath}</bdi>
    </SharedTooltipTrigger>
  );
}
