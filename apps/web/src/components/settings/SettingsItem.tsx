import { useGT } from "gt-react";
import { ChevronRightIcon, MoreVertical } from "lucide-react";
import type { ComponentPropsWithRef, ReactNode } from "react";

import { cn } from "../../lib/utils";
import { textDirection } from "../../textDirection";
import { Button } from "../ui/button";
import { Menu, MenuPopup, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SettingsStatusDot, type SettingsStatusTone } from "./SettingsStatusDot";

/** One thing in a settings list: an account, a server, a device, a key, a microphone. */
export function SettingsItem({
  icon,
  name,
  nameId,
  badge,
  status,
  detail,
  problem,
  remedy,
  actions,
  menu,
  onOpen,
  openLabel,
  muted = false,
  children,
  className,
  ...props
}: Omit<ComponentPropsWithRef<"div">, "title"> & {
  readonly icon?: ReactNode;
  readonly name: ReactNode;
  readonly nameId?: string;
  readonly badge?: ReactNode;
  readonly status?: { readonly tone: SettingsStatusTone; readonly label?: ReactNode } | undefined;
  /** One line under the name. */
  readonly detail?: ReactNode;
  /** What is wrong with it, in words. */
  readonly problem?: ReactNode;
  /** The button that fixes the problem. It moves under the words when the row is narrow. */
  readonly remedy?: ReactNode;
  readonly actions?: ReactNode;
  /** Menu items behind the ⋮ button. */
  readonly menu?: ReactNode;
  /** Opens the item. The whole row takes the click, and its own controls keep theirs. */
  readonly onOpen?: (() => void) | undefined;
  readonly openLabel?: string;
  /** Turned off or not available. */
  readonly muted?: boolean;
  /** Under the row, at the name's indent: an editor or details. */
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  const label = typeof name === "string" ? name : null;
  return (
    <div
      data-slot="settings-item"
      {...props}
      className={cn("group/settings-item @container/settings-item relative", className)}
    >
      <div
        className={cn(
          "relative flex min-h-14 items-center gap-3 py-2.5",
          remedy && "flex-wrap gap-y-2 @min-[32rem]/settings-item:flex-nowrap",
        )}
      >
        {onOpen ? (
          <button
            type="button"
            aria-label={openLabel ?? (label ? gt`Open ${{ name: label }}` : undefined)}
            onClick={onOpen}
            className="absolute -inset-x-3 inset-y-0.5 cursor-pointer rounded-lg outline-none transition-colors hover:bg-foreground/[0.04] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        ) : null}
        {icon ? (
          <span
            className={cn(
              "pointer-events-none flex size-5 shrink-0 items-center justify-center text-muted-foreground [&>svg]:size-4.5",
              muted && "opacity-50",
            )}
          >
            {icon}
          </span>
        ) : null}
        <div className="pointer-events-none min-w-0 flex-1 [&_a]:pointer-events-auto [&_button]:pointer-events-auto">
          <div className="flex min-w-0 items-center gap-2">
            <h3
              id={nameId}
              dir={label ? textDirection(label) : undefined}
              className={cn(
                "min-w-0 text-sm font-medium [overflow-wrap:anywhere]",
                muted ? "text-muted-foreground" : "text-foreground",
              )}
            >
              {name}
            </h3>
            {badge}
            {onOpen ? (
              <ChevronRightIcon
                aria-hidden
                className="size-3.5 shrink-0 text-muted-foreground/60 transition-colors group-hover/settings-item:text-foreground rtl:rotate-180"
              />
            ) : null}
          </div>
          {status || detail ? (
            <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
              {status ? <SettingsStatusDot tone={status.tone} /> : null}
              {status?.label ? <span className="shrink-0">{status.label}</span> : null}
              {/* The padding keeps a blurred account name from being cut off square. */}
              {detail ? (
                <span
                  className={cn(
                    "-m-2 min-w-0 truncate p-2",
                    // What went wrong is read in full, also on a phone.
                    (status?.tone === "warning" || status?.tone === "danger") &&
                      "@max-[32rem]/settings-item:whitespace-normal @max-[32rem]/settings-item:[overflow-wrap:anywhere]",
                  )}
                >
                  {detail}
                </span>
              ) : null}
            </div>
          ) : null}
          {problem ? (
            <p className="mt-0.5 text-xs text-destructive [overflow-wrap:anywhere]">{problem}</p>
          ) : null}
        </div>
        {remedy ? (
          <div
            className={cn(
              "relative order-last basis-full empty:hidden @min-[32rem]/settings-item:order-none @min-[32rem]/settings-item:basis-auto",
              icon && "ps-8 @min-[32rem]/settings-item:ps-0",
            )}
          >
            {remedy}
          </div>
        ) : null}
        {actions || menu ? (
          <div className="relative flex shrink-0 items-center gap-2">
            {menu ? (
              <Menu>
                <SharedTooltipTrigger
                  render={
                    <MenuTrigger
                      render={
                        <Button
                          size="icon-sm"
                          variant="ghost-muted"
                          aria-label={
                            label ? gt`More actions for ${{ name: label }}` : gt`More actions`
                          }
                        />
                      }
                    />
                  }
                  label={gt`More actions`}
                >
                  <MoreVertical />
                </SharedTooltipTrigger>
                <MenuPopup align="end">{menu}</MenuPopup>
              </Menu>
            ) : null}
            {actions}
          </div>
        ) : null}
      </div>
      {children ? <div className={cn("pb-4", icon ? "ps-8" : undefined)}>{children}</div> : null}
    </div>
  );
}
