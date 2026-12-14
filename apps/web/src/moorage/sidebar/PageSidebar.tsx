import { useLocation } from "@tanstack/react-router";
import { useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { SidebarChromeFooter, SidebarChromeHeader } from "~/components/sidebar/SidebarChrome";
import {
  SidebarContent,
  SidebarGroup,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebarMobile,
} from "~/components/ui/sidebar";
import { isElectron } from "~/env";
import { cn } from "~/lib/utils";
import { FirstStartDialog } from "../products/FirstStartDialog";
import { setFirstStart, useFirstStart } from "../products/firstStart";

/** The pages that put their own choices on the left; every other page keeps the thread list. */
const PAGES = /^\/(products\/.+|pull-requests|issues|workflows)\/?$/;

let slot: HTMLElement | null = null;
const listeners = new Set<() => void>();

function setSlot(next: HTMLElement | null) {
  if (slot === next) return;
  slot = next;
  for (const listener of listeners) listener();
}

/**
 * The app sidebar's content. The thread list stays mounted behind a page's own left side, so its
 * shortcuts and scroll position survive a visit to Work.
 */
export function PageSidebarSwitch({ children }: { readonly children: ReactNode }) {
  const starting = useFirstStart();
  const own = useLocation({ select: (location) => PAGES.test(location.pathname) });
  return (
    <>
      <div className={own ? "hidden" : "contents"}>{children}</div>
      {own ? (
        <>
          <SidebarChromeHeader isElectron={isElectron} />
          <SidebarContent className="min-h-full">
            <div ref={setSlot} className="flex flex-col" />
          </SidebarContent>
          <SidebarChromeFooter isElectron={isElectron} />
        </>
      ) : null}
      {starting ? (
        <FirstStartDialog
          projects={starting}
          open
          onOpenChange={(open) => (open ? undefined : setFirstStart(null))}
        />
      ) : null}
    </>
  );
}

/** Draws its children in the app sidebar, from the page that owns them. */
export function PageSidebar({ children }: { readonly children: ReactNode }) {
  const target = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => slot,
    () => null,
  );
  return target === null ? null : createPortal(children, target);
}

export function PageSidebarSection({
  title,
  children,
}: {
  readonly title?: string;
  readonly children: ReactNode;
}) {
  return (
    <SidebarGroup>
      {title ? (
        <h2 className="px-2 pt-1 pb-1.5 text-xs font-medium text-muted-foreground">{title}</h2>
      ) : null}
      {children}
    </SidebarGroup>
  );
}

export interface PageSidebarChoice<Value extends string> {
  readonly value: Value;
  readonly label: string;
  readonly icon?: ReactNode;
  readonly count?: number | string;
  /** A second line under the name. */
  readonly note?: string;
}

/** One choice of several, such as a state. On a phone, choosing also closes the drawer. */
export function PageSidebarChoices<Value extends string>({
  title,
  value,
  options,
  onChange,
  wrap = false,
}: {
  readonly title?: string;
  readonly value: Value | null;
  readonly options: ReadonlyArray<PageSidebarChoice<Value>>;
  readonly onChange: (value: Value) => void;
  /** Long names take a second line, where the start alone would not tell them apart. */
  readonly wrap?: boolean;
}) {
  const { isMobile, setOpenMobile } = useSidebarMobile();
  return (
    <PageSidebarSection {...(title ? { title } : {})}>
      <SidebarMenu>
        {options.map((option) => (
          <SidebarMenuItem key={option.value}>
            <SidebarMenuButton
              isActive={option.value === value}
              className={wrap ? "h-auto min-h-8 items-start" : undefined}
              aria-current={option.value === value ? "true" : undefined}
              onClick={() => {
                onChange(option.value);
                if (isMobile) setOpenMobile(false);
              }}
            >
              {option.icon}
              <span
                className={cn(
                  "min-w-0 flex-1",
                  wrap
                    ? cn("leading-snug whitespace-normal", option.note ? "" : "line-clamp-2")
                    : "truncate",
                )}
              >
                {/* The button keeps its last span on one line, so a long name sets its own. */}
                <span className={wrap ? "block whitespace-normal" : undefined}>{option.label}</span>
                {option.note ? (
                  <span className="block text-xs text-muted-foreground">{option.note}</span>
                ) : null}
              </span>
              {option.count === undefined ? null : (
                <span
                  className={cn(
                    "shrink-0 text-xs tabular-nums",
                    option.value === value ? "text-sidebar-foreground/70" : "text-muted-foreground",
                  )}
                >
                  {option.count}
                </span>
              )}
            </SidebarMenuButton>
          </SidebarMenuItem>
        ))}
      </SidebarMenu>
    </PageSidebarSection>
  );
}
