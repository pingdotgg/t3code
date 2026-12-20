import type { ComponentProps } from "react";
import type { ResizableWidthHandlers } from "~/hooks/useResizableWidth";
import { cn } from "~/lib/utils";

interface Props extends Pick<
  ComponentProps<"div">,
  "tabIndex" | "onKeyDown" | "onDoubleClick" | "aria-valuenow" | "aria-valuemin" | "aria-valuemax"
> {
  handlers: ResizableWidthHandlers;
  orientation?: "vertical" | "horizontal";
  className?: string;
  label?: string;
}

export function RightPanelResizeHandle({
  handlers,
  orientation = "vertical",
  className,
  label,
  ...separatorProps
}: Props) {
  const isHorizontal = orientation === "horizontal";
  return (
    <div
      role="separator"
      aria-label={label}
      aria-orientation={orientation}
      {...separatorProps}
      className={cn(
        isHorizontal
          ? "group absolute inset-x-0 -top-1 z-40 h-2 cursor-row-resize touch-none select-none outline-none any-pointer-coarse:-top-1.5 any-pointer-coarse:h-3"
          : "group absolute inset-y-0 -left-1 z-40 w-2 cursor-col-resize touch-none select-none outline-none any-pointer-coarse:-left-1.5 any-pointer-coarse:w-3",
        className,
      )}
      {...handlers}
    >
      <span
        aria-hidden
        className={cn(
          "pointer-events-none absolute bg-transparent transition-colors duration-150 group-hover:bg-primary/45 group-focus-visible:bg-primary/70 group-active:bg-primary/70",
          isHorizontal
            ? "inset-x-0 top-1/2 h-0.5 -translate-y-1/2"
            : "inset-y-0 left-1/2 w-0.5 -translate-x-1/2",
        )}
      />
      <span
        aria-hidden
        className={cn(
          "pointer-events-none absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-muted-foreground/50 opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-visible:bg-primary group-focus-visible:opacity-100 group-active:bg-primary group-active:opacity-100",
          isHorizontal ? "h-1 w-8" : "h-8 w-1",
        )}
      />
    </div>
  );
}
