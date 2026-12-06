import type { ReactNode } from "react";

import { cn } from "~/lib/utils";

const dockPillClass = (compact: boolean, className?: string) =>
  cn(
    // The dock's corner is its controls' corner plus its padding: 10 px, or 12 on phones.
    // In a pane narrower than its controls, as beside a file tree, they wrap instead of spilling.
    "pointer-events-auto flex max-w-full flex-wrap items-center justify-center rounded-(--dock-corner) border bg-popover/94 p-0.75 shadow-lg/5 [--dock-corner:calc(var(--dock-radius)+--spacing(0.75))]",
    compact
      ? "gap-0.5 [--dock-control:--spacing(7.5)] [--dock-radius:calc(var(--radius-lg)+1px)] [--dock-text:13px]"
      : "gap-1 [--dock-control:--spacing(7)] [--dock-radius:calc(var(--radius-md)+1px)] [--dock-text:var(--text-xs)]",
    className,
  );

/** A single floating dock pill centred over a viewer's bottom edge (e.g. disabled notice). */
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
        className={dockPillClass(props.compact, props.className)}
      >
        {props.children}
      </div>
    </div>
  );
}

/**
 * Floating left and right dock pills anchored to opposite bottom edges, so state changes on
 * one side never move controls on the other.
 */
export function ViewerDockBar(props: {
  readonly compact: boolean;
  readonly label: string;
  readonly left?: ReactNode;
  readonly right?: ReactNode;
  readonly className?: string;
}) {
  return (
    <div
      role="toolbar"
      aria-label={props.label}
      className={cn(
        "pointer-events-none absolute inset-x-0 flex flex-wrap items-center justify-between gap-2",
        props.compact ? "bottom-3 px-2" : "bottom-4 px-3",
        props.className,
      )}
    >
      {props.left ? <div className={dockPillClass(props.compact)}>{props.left}</div> : <span />}
      {props.right ? (
        <div className={dockPillClass(props.compact, "ml-auto")}>{props.right}</div>
      ) : null}
    </div>
  );
}
