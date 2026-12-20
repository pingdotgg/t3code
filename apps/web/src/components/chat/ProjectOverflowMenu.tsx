import { ChevronDownIcon, EllipsisIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function ProjectOverflowMenu({
  triggerIcon,
  label,
  chooseLabel,
  open,
  onOpenChange,
  primary,
  children,
  footer,
}: {
  triggerIcon?: ReactNode;
  label: string;
  chooseLabel: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  primary: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <Menu
      open={open}
      onOpenChange={(next) => {
        if (next) setExpanded(false);
        onOpenChange(next);
      }}
    >
      <SharedTooltipTrigger
        label={label}
        render={
          <MenuTrigger render={<Button variant="ghost" size="icon-xs" aria-label={label} />} />
        }
      >
        {triggerIcon ?? <EllipsisIcon aria-hidden />}
      </SharedTooltipTrigger>
      <MenuPopup align="end" alignOffset={-4} width="panel">
        {primary && (
          <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center divide-x divide-border">
            {primary}
            <MenuItem
              aria-label={chooseLabel}
              aria-expanded={expanded}
              closeOnClick={false}
              onClick={() => setExpanded(!expanded)}
            >
              <ChevronDownIcon aria-hidden className={expanded ? "rotate-180" : undefined} />
            </MenuItem>
          </div>
        )}
        {primary && expanded && <MenuSeparator />}
        {(!primary || expanded) && children}
        {footer}
      </MenuPopup>
    </Menu>
  );
}
