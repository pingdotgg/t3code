import type { ReactNode } from "react";

import { cn } from "~/lib/utils";

/** The floating Option C dock centred over a viewer's bottom edge. */
export function ViewerDock(props: {
  readonly compact: boolean;
  readonly label: string;
  readonly children: ReactNode;
  readonly className?: string;
}) {
  return (
    <div
      className={cn(
        "pointer-events-none absolute inset-x-0 flex justify-center",
        props.compact ? "bottom-3 px-2" : "bottom-4 px-3",
      )}
    >
      <div
        role="toolbar"
        aria-label={props.label}
        className={cn(
          // The dock's corner is its controls' corner plus its padding: 10 px, or 12 on phones.
          // In a pane narrower than its controls, as beside a file tree, they wrap instead of spilling.
          "pointer-events-auto flex max-w-full flex-wrap items-center justify-center rounded-(--dock-corner) border bg-popover/94 p-0.75 shadow-lg/5 [--dock-corner:calc(var(--dock-radius)+--spacing(0.75))]",
          props.compact
            ? "gap-0.5 [--dock-control:--spacing(7.5)] [--dock-radius:calc(var(--radius-lg)+1px)] [--dock-text:13px]"
            : "gap-1 [--dock-control:--spacing(7)] [--dock-radius:calc(var(--radius-md)+1px)] [--dock-text:var(--text-xs)]",
          props.className,
        )}
      >
        {props.children}
      </div>
    </div>
  );
}
