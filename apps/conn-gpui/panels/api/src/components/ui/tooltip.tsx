import { Tooltip as BaseTooltip } from "@base-ui/react/tooltip";
import type * as React from "react";

/** `chrome::TOOLTIP_SHOW_DELAY`. */
export const TOOLTIP_DELAY_MS = 600;

export const TooltipProvider = BaseTooltip.Provider;

/** `ConnTooltipExt::conn_tooltip`: popover fill, border, small shadow. */
export function Tooltip({
  label,
  render,
}: {
  label: string;
  render: React.ReactElement<Record<string, unknown>>;
}) {
  return (
    <BaseTooltip.Root>
      <BaseTooltip.Trigger render={render} />
      <BaseTooltip.Portal>
        <BaseTooltip.Positioner sideOffset={6} className="z-50">
          <BaseTooltip.Popup className="rounded-md border border-border bg-popover px-2 py-1 text-xs text-popover-foreground shadow-[0_4px_10px_-2px_rgb(0_0_0/10%)] dark:shadow-[0_4px_10px_-2px_rgb(0_0_0/24%)]">
            {label}
          </BaseTooltip.Popup>
        </BaseTooltip.Positioner>
      </BaseTooltip.Portal>
    </BaseTooltip.Root>
  );
}
