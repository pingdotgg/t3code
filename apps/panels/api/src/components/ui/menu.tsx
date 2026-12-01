import { Menu as BaseMenu } from "@base-ui/react/menu";
import type * as React from "react";

import { Icon } from "@/components/Icon";
import { cn } from "@/lib/utils";

export const Menu = BaseMenu.Root;
export const MenuTrigger = BaseMenu.Trigger;
export const MenuRadioGroup = BaseMenu.RadioGroup;

/** `chrome::dropdown_menu`: `dropdown-glass`, 6px under the trigger, start-aligned. */
export function MenuPopup({
  className,
  align = "start",
  children,
}: {
  className?: string;
  align?: "start" | "end";
  children: React.ReactNode;
}) {
  return (
    <BaseMenu.Portal>
      <BaseMenu.Positioner align={align} sideOffset={6} className="z-50 outline-none">
        <BaseMenu.Popup
          className={cn(
            "flex max-h-[var(--available-height)] min-w-40 max-w-80 flex-col overflow-y-auto rounded-xl border border-foreground/8 bg-popover p-1 text-popover-foreground shadow-[0_16px_40px_-18px_rgb(0_0_0/55%)] outline-none dark:shadow-[0_18px_44px_-18px_rgb(0_0_0/80%)]",
            className,
          )}
        >
          {children}
        </BaseMenu.Popup>
      </BaseMenu.Positioner>
    </BaseMenu.Portal>
  );
}

const rowClass =
  "flex min-h-7 w-full cursor-pointer select-none items-center gap-2 rounded-lg px-2 py-1 text-sm leading-5 text-foreground outline-none data-[highlighted]:bg-shell-highlight";

export function MenuItem({
  className,
  children,
  checked = false,
  ...props
}: React.ComponentProps<typeof BaseMenu.Item> & { checked?: boolean }) {
  return (
    <BaseMenu.Item className={cn(rowClass, checked && "bg-foreground/8", className)} {...props}>
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {checked ? <Icon name="check" size={14} /> : null}
    </BaseMenu.Item>
  );
}

/** A choice row: choosing closes the menu (and focus returns to its trigger), as a native
 * menu does. */
export function MenuRadioItem({
  className,
  children,
  closeOnClick = true,
  ...props
}: React.ComponentProps<typeof BaseMenu.RadioItem>) {
  return (
    <BaseMenu.RadioItem
      className={cn(rowClass, "data-[checked]:bg-foreground/8", className)}
      closeOnClick={closeOnClick}
      {...props}
    >
      <span className="min-w-0 flex-1 truncate">{children}</span>
      <BaseMenu.RadioItemIndicator>
        <Icon name="check" size={14} />
      </BaseMenu.RadioItemIndicator>
    </BaseMenu.RadioItem>
  );
}

export function MenuSeparator() {
  return <BaseMenu.Separator className="mx-2 my-1 h-px shrink-0 bg-foreground/8" />;
}
