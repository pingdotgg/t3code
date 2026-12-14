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
import { useCutTooltip } from "./cutTooltip";
import { usePageSidebarName } from "./pages";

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
  const own = usePageSidebarName() !== null;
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
  /** A few words under the name. */
  readonly note?: string;
}

/** One choice of several, such as a state. On a phone, choosing also closes the drawer. */
export function PageSidebarChoices<Value extends string>({
  title,
  value,
  options,
  onChange,
}: {
  readonly title?: string;
  readonly value: Value | null;
  readonly options: ReadonlyArray<PageSidebarChoice<Value>>;
  readonly onChange: (value: Value) => void;
  /** Does nothing: names take one line. Goes once no page passes it. */
  readonly wrap?: boolean;
}) {
  return (
    <PageSidebarSection {...(title ? { title } : {})}>
      <SidebarMenu>
        {options.map((option) => (
          <Choice
            key={option.value}
            option={option}
            chosen={option.value === value}
            onChoose={() => onChange(option.value)}
          />
        ))}
      </SidebarMenu>
    </PageSidebarSection>
  );
}

function Choice({
  option,
  chosen,
  onChoose,
}: {
  readonly option: PageSidebarChoice<string>;
  readonly chosen: boolean;
  readonly onChoose: () => void;
}) {
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const tooltip = useCutTooltip(option.label, "right");
  // The button's own grey is too faint to read, and it recolours an icon that stands directly in it.
  const quiet = chosen
    ? "text-sidebar-foreground"
    : "text-sidebar-muted-foreground group-hover/menu-item:text-sidebar-foreground";
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        isActive={chosen}
        className={option.note ? "h-auto items-start" : undefined}
        aria-current={chosen ? "true" : undefined}
        onClick={() => {
          onChoose();
          if (isMobile) setOpenMobile(false);
        }}
        {...tooltip}
      >
        {option.icon ? (
          <span className={cn("flex h-5 shrink-0 items-center", quiet)}>{option.icon}</span>
        ) : null}
        <span className={cn("block min-w-0 flex-1", quiet)}>
          <span data-cut-name className="block truncate">
            {option.label}
          </span>
          {option.note ? (
            <span className="block truncate text-xs font-normal">{option.note}</span>
          ) : null}
        </span>
        {option.count === undefined ? null : (
          <span className={cn("shrink-0 text-xs leading-5 tabular-nums", quiet)}>
            {option.count}
          </span>
        )}
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}
