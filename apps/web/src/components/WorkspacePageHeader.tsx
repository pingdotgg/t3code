import type { ComponentPropsWithoutRef } from "react";

import { cn } from "../lib/utils";
import { RailGroupTabs } from "./sidebar/RailGroupTabs";
import { COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS } from "../workspaceTitlebar";

export function WorkspacePageHeader({
  electron = false,
  reserveNativeControls = electron,
  railGroupTabs = true,
  wrapActions = false,
  className,
  children,
  ...props
}: ComponentPropsWithoutRef<"header"> & {
  readonly electron?: boolean;
  readonly reserveNativeControls?: boolean;
  /** A page with panel controls can place RailGroupTabs before them. */
  readonly railGroupTabs?: boolean;
  /** Keep the title and group navigation together above WorkspacePageActions on narrow panes. */
  readonly wrapActions?: boolean;
}) {
  return (
    <header
      className={cn(
        "@container/page-header flex min-h-[var(--workspace-topbar-height)]! shrink-0 items-center gap-3 border-border/70 bg-background pl-(--workspace-gutter-start) pr-(--workspace-gutter-end) [[data-panel-animations=true]_&]:motion-safe:transition-[padding-left,padding-right] [[data-panel-animations=true]_&]:motion-safe:duration-(--panel-animation-duration) [[data-panel-animations=true]_&]:motion-safe:ease-out",
        wrapActions
          ? "flex-wrap gap-y-0"
          : "h-[var(--workspace-topbar-height)]! max-h-[var(--workspace-topbar-height)]!",
        electron && "drag-region",
        reserveNativeControls && "wco:pr-(--workspace-native-controls-inset)",
        COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
        className,
      )}
      {...props}
    >
      {children}
      {railGroupTabs ? <RailGroupTabs /> : null}
    </header>
  );
}

export function WorkspacePageActions({ className, ...props }: ComponentPropsWithoutRef<"div">) {
  return (
    <div
      className={cn(
        "ms-auto flex min-w-0 flex-wrap items-center @max-[32rem]/page-header:mb-2 @max-[32rem]/page-header:w-full",
        className,
      )}
      {...props}
    />
  );
}
