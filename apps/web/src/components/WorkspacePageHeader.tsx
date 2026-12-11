import type { ComponentPropsWithoutRef } from "react";

import { cn } from "../lib/utils";
import {
  COLLAPSED_RIGHT_SIDEBAR_TITLEBAR_INSET_CLASS,
  COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
} from "../workspaceTitlebar";

export function WorkspacePageHeader({
  electron = false,
  reserveNativeControls,
  reserveLeadingControls = true,
  className,
  ...props
}: ComponentPropsWithoutRef<"header"> & {
  readonly electron?: boolean;
  readonly reserveNativeControls?: boolean;
  readonly reserveLeadingControls?: boolean;
}) {
  const shouldReserveNativeControls = reserveNativeControls ?? electron;
  const ownsRightEdge = reserveNativeControls ?? true;
  return (
    <header
      className={cn(
        "flex h-[var(--workspace-topbar-height)]! min-h-[var(--workspace-topbar-height)]! max-h-[var(--workspace-topbar-height)]! shrink-0 items-center gap-3 pl-(--workspace-gutter-start) pr-(--workspace-gutter-end) [[data-panel-animations=true]_&]:motion-safe:transition-[padding-left,padding-right] [[data-panel-animations=true]_&]:motion-safe:duration-(--panel-animation-duration) [[data-panel-animations=true]_&]:motion-safe:ease-out",
        electron && "drag-region",
        shouldReserveNativeControls && "wco:pr-(--workspace-native-controls-inset)",
        reserveLeadingControls && COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
        ownsRightEdge && COLLAPSED_RIGHT_SIDEBAR_TITLEBAR_INSET_CLASS,
        className,
      )}
      {...props}
    />
  );
}
