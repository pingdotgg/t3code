import type * as React from "react";

import { Icon, type IconName } from "@/components/Icon";
import { cn } from "@/lib/utils";

// Ports of `apps/conn-gpui/crates/conn-ui/src/chrome.rs`, the native panels' chrome.

/** `chrome::icon_button`: 24px ghost pill, 14px muted glyph; `toolbar` makes it the 32px
 * bordered `shell-control` square the API toolbar uses. Disabled dims to 64%. */
export function IconButton({
  icon,
  label,
  toolbar = false,
  className,
  ...props
}: Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "children"> & {
  icon: IconName;
  label: string;
  toolbar?: boolean;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      className={cn(
        "flex shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground outline-none hover:bg-shell-highlight focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-default disabled:opacity-64 disabled:hover:bg-transparent aria-expanded:bg-shell-highlight",
        toolbar
          ? "size-8 border border-shell-divider-header bg-shell-control disabled:hover:bg-shell-control"
          : "size-6",
        className,
      )}
      {...props}
    >
      <Icon name={icon} size={14} />
    </button>
  );
}

/** `chrome::text_button`: `h-6 gap-1 px-[7px] text-xs`, 14px muted glyph. */
export function TextButton({
  icon,
  children,
  className,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { icon?: IconName }) {
  return (
    <button
      type="button"
      className={cn(
        "flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md px-[7px] text-xs text-foreground outline-none hover:bg-shell-highlight focus-visible:ring-1 focus-visible:ring-ring aria-expanded:bg-shell-highlight",
        className,
      )}
      {...props}
    >
      {icon ? <Icon name={icon} size={14} className="text-muted-foreground" /> : null}
      {children}
    </button>
  );
}

export interface SectionTab<T extends string> {
  readonly id: T;
  readonly label: string;
  readonly count?: number;
}

/** `chrome::section_tabs`: `h-9 gap-4 ps-4 pe-toolbar-end`, a 2px primary bar on the divider
 * under the active tab, muted counts above zero, `trailing` at the far end. */
export function SectionTabs<T extends string>({
  label,
  tabs,
  value,
  onChange,
  trailing,
}: {
  label: string;
  tabs: readonly SectionTab<T>[];
  value: T;
  onChange: (tab: T) => void;
  trailing?: React.ReactNode;
}) {
  return (
    <div
      role="tablist"
      aria-label={label}
      className="flex h-9 shrink-0 items-stretch gap-4 border-b border-shell-divider ps-4 pe-[11.5px]"
    >
      {tabs.map((tab) => {
        const active = tab.id === value;
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(tab.id)}
            className={cn(
              "relative flex shrink-0 cursor-pointer items-center gap-1.5 text-ui outline-none focus-visible:text-foreground",
              active ? "text-foreground" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {tab.label}
            {tab.count ? (
              <span className="text-muted-foreground tabular-nums">{tab.count}</span>
            ) : null}
            {active ? (
              <span className="absolute inset-x-0 -bottom-px h-0.5 rounded-full bg-primary" />
            ) : null}
          </button>
        );
      })}
      {trailing ? <div className="ms-auto flex min-w-0 items-center gap-2">{trailing}</div> : null}
    </div>
  );
}

/** `chrome::checkbox` at the header rows' 14px: primary fill with a 12px check when on. */
export function Checkbox({
  checked,
  onToggle,
  label,
}: {
  checked: boolean;
  onToggle: () => void;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={onToggle}
      className={cn(
        "flex size-3.5 shrink-0 cursor-pointer items-center justify-center rounded-[4px] outline-none focus-visible:ring-1 focus-visible:ring-ring",
        checked
          ? "bg-primary text-primary-foreground"
          : "border border-input bg-background dark:bg-input/32",
      )}
    >
      {checked ? <Icon name="check" size={12} /> : null}
    </button>
  );
}

/** `chrome::warning_notice`. */
export function WarningNotice({ children }: { children: React.ReactNode }) {
  return (
    <div className="m-1 flex shrink-0 items-center gap-2 rounded-lg bg-warning/10 px-3 py-2 text-ui text-warning">
      <Icon name="error-circle" size={16} />
      <div className="min-w-0 break-words">{children}</div>
    </div>
  );
}

/** `chrome::empty_state`: muted centered text. */
export function EmptyState({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-0 w-full flex-1 items-center justify-center gap-2 px-4 text-center text-ui text-muted-foreground">
      {children}
    </div>
  );
}
