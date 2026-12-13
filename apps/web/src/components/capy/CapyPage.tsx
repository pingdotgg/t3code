import { useGT } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon, XIcon, type LucideIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { isElectron } from "../../env";
import { cn } from "../../lib/utils";
import { SidebarInset } from "../ui/sidebar";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

/**
 * Building blocks for Capy-style list pages (Threads, Automations, Explore, Drive, Memory):
 * a 44px title bar, segmented filter pills, removable filter chips, collapsible groups and
 * dense rows. Every page composes these so the pages read as one system.
 */

export function CapyPageShell({ children }: { children: ReactNode }) {
  return <SidebarInset className="h-dvh min-h-0 overflow-hidden">{children}</SidebarInset>;
}

export function CapyPageHeader({
  title,
  crumbs,
  actions,
}: {
  title: ReactNode;
  /** Earlier breadcrumb steps, shown before the title with a chevron. */
  crumbs?: ReadonlyArray<{ id: string; label: ReactNode; onClick?: () => void }>;
  actions?: ReactNode;
}) {
  return (
    <header
      className={cn(
        "flex h-11 shrink-0 items-center gap-2 border-b border-border pr-2 pl-4.5",
        isElectron && "drag-region",
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-1.5 text-ui font-medium">
        {crumbs?.map((crumb) => (
          <span key={crumb.id} className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={crumb.onClick}
              className="text-muted-foreground [-webkit-app-region:no-drag] hover:text-foreground"
            >
              {crumb.label}
            </button>
            <ChevronRightIcon className="size-3.5 text-muted-foreground" />
          </span>
        ))}
        <span className="truncate text-foreground">{title}</span>
      </div>
      {actions ? (
        <div className="flex shrink-0 items-center gap-0.5 [-webkit-app-region:no-drag]">
          {actions}
        </div>
      ) : null}
    </header>
  );
}

export function CapyIconButton({
  label,
  icon: Icon,
  onClick,
  active = false,
  className,
  bordered = false,
}: {
  label: string;
  icon: LucideIcon;
  onClick?: () => void;
  active?: boolean;
  className?: string;
  bordered?: boolean;
}) {
  return (
    <SharedTooltipTrigger
      render={
        <button
          type="button"
          aria-label={label}
          aria-pressed={active || undefined}
          onClick={onClick}
          className={cn(
            "flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground",
            bordered && "border border-border",
            active && "bg-secondary text-foreground",
            className,
          )}
        />
      }
      label={label}
    >
      <Icon className="size-3.5" />
    </SharedTooltipTrigger>
  );
}

export function CapyToolbar({ children }: { children: ReactNode }) {
  return <div className="flex flex-col gap-2 px-2 pt-2">{children}</div>;
}

export function CapySegmented<T extends string>({
  options,
  value,
  onChange,
  trailing,
}: {
  options: ReadonlyArray<{ value: T; label: ReactNode }>;
  value: T;
  onChange: (value: T) => void;
  trailing?: ReactNode;
}) {
  return (
    <div className="flex items-center gap-1.5">
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5" role="tablist">
        {options.map((option) => {
          const selected = option.value === value;
          return (
            <button
              key={option.value}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => onChange(option.value)}
              className={cn(
                "h-7 rounded-md border px-2.5 text-xs font-medium transition-colors",
                selected
                  ? "border-input bg-secondary text-foreground"
                  : "border-border text-muted-foreground hover:bg-accent hover:text-foreground",
              )}
            >
              {option.label}
            </button>
          );
        })}
      </div>
      {trailing ? <div className="flex shrink-0 items-center gap-1.5">{trailing}</div> : null}
    </div>
  );
}

export function CapyFilterChip({
  icon: Icon,
  field,
  operator,
  value,
  onRemove,
}: {
  icon?: LucideIcon;
  field: ReactNode;
  operator: ReactNode;
  value: ReactNode;
  onRemove?: () => void;
}) {
  const gt = useGT();
  return (
    <div className="flex h-6 w-fit items-stretch overflow-hidden rounded-md border border-border text-xs font-medium">
      <span className="flex items-center gap-1 px-2 text-foreground">
        {Icon ? <Icon className="size-3 text-muted-foreground" /> : null}
        {field}
      </span>
      <span className="flex items-center border-l border-border px-2 text-muted-foreground">
        {operator}
      </span>
      <span className="flex items-center border-l border-border px-2 text-foreground">{value}</span>
      {onRemove ? (
        <button
          type="button"
          aria-label={gt`Remove filter`}
          onClick={onRemove}
          className="flex items-center border-l border-border px-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <XIcon className="size-3" />
        </button>
      ) : null}
    </div>
  );
}

export function CapyGroup({
  title,
  count,
  defaultOpen = true,
  collapsible = true,
  actions,
  children,
}: {
  title: ReactNode;
  count?: number;
  defaultOpen?: boolean;
  collapsible?: boolean;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const Chevron = open ? ChevronDownIcon : ChevronRightIcon;
  return (
    <section className="flex flex-col">
      <div className="flex h-9 items-center rounded-md bg-capy-section pr-2">
        <button
          type="button"
          disabled={!collapsible}
          onClick={() => setOpen((value) => !value)}
          className="flex h-full min-w-0 flex-1 items-center gap-2 px-3 text-left text-ui font-medium text-foreground"
        >
          {collapsible ? (
            <Chevron className="size-3 text-muted-foreground" />
          ) : (
            <span className="w-3" />
          )}
          <span className="truncate">{title}</span>
          {count !== undefined ? (
            <span className="text-muted-foreground tabular-nums">{count}</span>
          ) : null}
        </button>
        {actions}
      </div>
      {open || !collapsible ? <div className="flex flex-col py-1">{children}</div> : null}
    </section>
  );
}

export function CapyRow({
  leading,
  children,
  trailing,
  onClick,
  className,
}: {
  leading?: ReactNode;
  children: ReactNode;
  trailing?: ReactNode;
  onClick?: () => void;
  className?: string;
}) {
  const Tag = onClick ? "button" : "div";
  return (
    <Tag
      type={onClick ? "button" : undefined}
      onClick={onClick}
      className={cn(
        "flex h-11 w-full min-w-0 items-center gap-2.5 rounded-md px-4 pl-8 text-left text-ui",
        onClick && "cursor-pointer hover:bg-accent",
        className,
      )}
    >
      {leading ? <span className="flex shrink-0 items-center">{leading}</span> : null}
      <span className="flex min-w-0 flex-1 items-center gap-2.5">{children}</span>
      {trailing ? (
        <span className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
          {trailing}
        </span>
      ) : null}
    </Tag>
  );
}

export function CapyBadge({ icon: Icon, children }: { icon?: LucideIcon; children: ReactNode }) {
  return (
    <span className="inline-flex h-6 items-center gap-1 rounded-full border border-input px-2 text-xs font-medium text-foreground">
      {Icon ? <Icon className="size-3" /> : null}
      {children}
    </span>
  );
}

export function CapyEmpty({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-36 items-center justify-center text-ui font-medium text-muted-foreground">
      {children}
    </div>
  );
}

export function CapyCard({
  icon,
  title,
  description,
  footer,
  onClick,
  muted = false,
}: {
  icon?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  footer?: ReactNode;
  onClick?: () => void;
  muted?: boolean;
}) {
  const Tag = onClick ? "button" : "div";
  return (
    <Tag
      type={onClick ? "button" : undefined}
      onClick={onClick}
      className={cn(
        "flex flex-col gap-1.5 rounded-lg border border-border bg-card p-4 text-left",
        onClick && "cursor-pointer hover:bg-capy-raised",
        muted && "opacity-60",
      )}
    >
      <span className="flex items-center gap-2 text-ui font-medium text-foreground">
        {icon}
        {title}
      </span>
      {description ? (
        <span className="text-ui leading-snug text-muted-foreground">{description}</span>
      ) : null}
      {footer ? <span className="mt-1.5 flex flex-wrap gap-1.5">{footer}</span> : null}
    </Tag>
  );
}

export function CapyScroll({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn("min-h-0 flex-1 overflow-y-auto px-2 pt-3 pb-6", className)}>
      <div className="flex flex-col gap-1.5">{children}</div>
    </div>
  );
}
