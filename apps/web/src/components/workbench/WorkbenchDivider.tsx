import { useGT } from "gt-react";
import type { useResizableWidth, UseResizableWidthOptions } from "~/hooks/useResizableWidth";
import { cn } from "~/lib/utils";

export function WorkbenchDivider({
  width,
  setWidth,
  handlers,
  minWidth,
  maxWidth,
  defaultWidth,
  edge,
}: ReturnType<typeof useResizableWidth> & UseResizableWidthOptions) {
  const gt = useGT();
  const reverse = edge === "left";
  return (
    <div
      {...handlers}
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-valuemin={minWidth}
      aria-valuemax={maxWidth}
      aria-valuenow={width}
      aria-label={reverse ? gt`Resize companion chat` : gt`Resize file tree`}
      className={cn(
        "relative z-30 -mx-[5px] w-[10px] shrink-0 cursor-col-resize touch-none select-none after:absolute after:inset-y-0 after:left-1/2 after:w-px after:-translate-x-1/2 after:bg-transparent hover:after:w-[2px] hover:after:bg-primary/60 active:after:w-[2px] active:after:bg-primary focus-visible:after:bg-primary",
        reverse && "order-1",
      )}
      onDoubleClick={() => setWidth(defaultWidth)}
      onKeyDown={(event) => {
        if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
          event.preventDefault();
          setWidth(width + ((event.key === "ArrowLeft") === reverse ? 12 : -12));
        }
      }}
    />
  );
}
