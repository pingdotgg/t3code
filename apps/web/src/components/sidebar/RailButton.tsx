import type { ReactNode, Ref } from "react";

import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

/** A group of rail buttons below the first: one rule above it, one gap between its buttons. */
export const RAIL_GROUP =
  "flex w-full flex-col items-center gap-1 border-t border-sidebar-border py-2";

/**
 * An icon button on the rail, with its tooltip to the right. A badge is a count drawn over the
 * icon's corner; the label must say the count too, as the badge is hidden from screen readers.
 */
export function RailButton({
  label,
  tooltip = label,
  pressed,
  badge = null,
  onClick,
  buttonRef,
  children,
}: {
  label: string;
  tooltip?: string;
  pressed?: boolean;
  badge?: string | null;
  onClick: () => void;
  buttonRef?: Ref<HTMLButtonElement>;
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            aria-label={label}
            {...(pressed === undefined ? {} : { "aria-pressed": pressed })}
            className="relative [-webkit-app-region:no-drag]"
            onClick={onClick}
            ref={buttonRef}
            size="icon"
            variant={pressed ? "secondary" : "ghost"}
          />
        }
      >
        {children}
        {badge === null ? null : (
          <span
            aria-hidden="true"
            className="absolute -top-0.5 -right-0.5 min-w-4 rounded-full bg-primary px-1 text-center text-3xs leading-4 font-semibold text-primary-foreground tabular-nums"
          >
            {badge}
          </span>
        )}
      </TooltipTrigger>
      <TooltipPopup side="right">{tooltip}</TooltipPopup>
    </Tooltip>
  );
}
