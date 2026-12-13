import { useGT } from "gt-react";
import type { LucideIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, type CSSProperties, type ReactNode } from "react";

import { cn } from "../../lib/utils";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui/menu";
import { RefreshIcon } from "../ui/refresh-icon";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

/**
 * Extra pieces for Capy's tracker list pages (Issues, Pull requests): menu-backed toolbar icon
 * buttons, the chip row with its Clear, skeleton rows, empty states and dense 44px rows.
 */

export const CAPY_ICON_BUTTON_CLASS =
  "relative flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-hidden hover:bg-accent hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset disabled:pointer-events-none disabled:opacity-50 data-popup-open:bg-accent data-popup-open:text-foreground";

/** A dense list row: indented under its group header, 44px tall, 13px text. */
export const CAPY_LIST_ROW_CLASS =
  "flex h-11 w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-md pr-4 pl-8 text-left text-ui outline-hidden focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset";

/** The id column: muted, tabular, never squeezed. */
export const CAPY_ROW_ID_CLASS = "shrink-0 text-ui text-muted-foreground tabular-nums";

/** Renders inside a `Menu`: a 28px icon button that opens it, with an optional count badge. */
export function CapyMenuIconButton({
  label,
  icon: Icon,
  count = 0,
  bordered = true,
  active = false,
}: {
  label: string;
  icon: LucideIcon;
  count?: number;
  bordered?: boolean;
  /** Something behind the menu is in effect, such as a saved view. */
  active?: boolean;
}) {
  return (
    <SharedTooltipTrigger
      render={
        <MenuTrigger
          aria-label={label}
          render={
            <button
              type="button"
              className={cn(
                CAPY_ICON_BUTTON_CLASS,
                bordered && "border border-border",
                active && "bg-secondary text-foreground",
              )}
            />
          }
        />
      }
      label={label}
    >
      <Icon aria-hidden className="size-3.5" />
      {count > 0 ? (
        <span className="absolute -top-1.5 -right-1.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-primary px-1 text-3xs font-medium text-primary-foreground tabular-nums">
          {count}
        </span>
      ) : null}
    </SharedTooltipTrigger>
  );
}

/** A single-choice menu behind a 28px icon button, for display options such as sort order. */
export function CapyRadioMenu<Value extends string>({
  label,
  icon,
  heading,
  value,
  options,
  onChange,
}: {
  label: string;
  icon: LucideIcon;
  heading?: ReactNode;
  value: Value;
  options: ReadonlyArray<{ value: Value; label: string; Icon?: LucideIcon | undefined }>;
  onChange: (value: Value) => void;
}) {
  return (
    <Menu>
      <CapyMenuIconButton label={label} icon={icon} />
      <MenuPopup align="end" side="bottom">
        {heading ? (
          <div className="px-2 pt-1 pb-1.5 text-xs font-medium text-muted-foreground">
            {heading}
          </div>
        ) : null}
        <MenuRadioGroup value={value} onValueChange={(next) => onChange(next as Value)}>
          {options.map((option) => (
            <MenuRadioItem key={option.value} value={option.value}>
              <span className="flex min-w-0 items-center gap-2">
                {option.Icon ? <option.Icon aria-hidden className="size-3.5" /> : null}
                {option.label}
              </span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}

export function CapyRefreshButton({
  label,
  refreshing,
  onRefresh,
}: {
  label: string;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  return (
    <SharedTooltipTrigger
      render={
        <button
          type="button"
          aria-label={label}
          disabled={refreshing}
          onClick={onRefresh}
          className={CAPY_ICON_BUTTON_CLASS}
        />
      }
      label={label}
      disabled={false}
    >
      <RefreshIcon size="sm" refreshing={refreshing} />
    </SharedTooltipTrigger>
  );
}

export function CapyTextButton({
  children,
  onClick,
  disabled = false,
  outlined = true,
  className,
}: {
  children: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  outlined?: boolean;
  className?: string;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium text-muted-foreground outline-hidden hover:bg-accent hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset disabled:pointer-events-none disabled:opacity-50",
        outlined && "border border-border text-foreground",
        className,
      )}
    >
      {children}
    </button>
  );
}

/** Active filter chips, wrapping, with Clear pinned to the right when anything can be cleared. */
export function CapyChipRow({
  children,
  onClear,
}: {
  children: ReactNode;
  onClear?: (() => void) | undefined;
}) {
  const gt = useGT();
  return (
    <div className="flex items-start gap-2">
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">{children}</div>
      {onClear ? (
        <button
          type="button"
          onClick={onClear}
          className="h-6 shrink-0 rounded-md px-2 text-xs font-medium text-muted-foreground outline-hidden hover:bg-accent hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
        >
          {gt({ context: "button that removes every list filter" })`Clear`}
        </button>
      ) : null}
    </div>
  );
}

/** A label as Capy draws it on a row: an outlined pill led by the label's color dot. */
export function CapyLabelPill({ name, color }: { name: string; color: string | null }) {
  return (
    <span className="inline-flex h-5 max-w-32 min-w-0 shrink items-center gap-1 rounded-full border border-border px-1.5 text-xs text-foreground">
      <span
        aria-hidden
        className="size-2 shrink-0 rounded-full bg-muted-foreground"
        style={color ? ({ backgroundColor: color } as CSSProperties) : undefined}
      />
      <span className="truncate">{name}</span>
    </span>
  );
}

const SKELETON_ROWS = [
  { id: "a", title: "w-3/5" },
  { id: "b", title: "w-2/5" },
  { id: "c", title: "w-1/2" },
  { id: "d", title: "w-2/3" },
  { id: "e", title: "w-1/3" },
  { id: "f", title: "w-3/5" },
  { id: "g", title: "w-1/2" },
] as const;

/** A group header and rows in the list's own geometry, pulsing while the first page loads. */
export function CapyListSkeleton({ rows = 7, caption }: { rows?: number; caption?: string }) {
  const gt = useGT();
  return (
    <div role="status" aria-label={caption ?? gt`Loading`} className="flex flex-col">
      <div className="flex h-9 items-center gap-2 rounded-md bg-capy-section px-3">
        <span className="size-3 rounded-sm bg-muted-foreground/15" />
        <span className="h-3 w-24 rounded bg-muted-foreground/15" />
        {caption ? (
          <span className="ml-auto truncate text-xs text-muted-foreground">{caption}</span>
        ) : null}
      </div>
      <div className="flex flex-col py-1 motion-safe:animate-skeleton">
        {SKELETON_ROWS.slice(0, rows).map((row) => (
          <div key={row.id} className="flex h-11 items-center gap-2.5 pr-4 pl-8">
            <span className="size-3.5 shrink-0 rounded-full bg-muted-foreground/15" />
            <span className="h-3 w-9 shrink-0 rounded bg-muted-foreground/15" />
            <span className="size-4 shrink-0 rounded-full bg-muted-foreground/15" />
            <span className={cn("h-3 rounded bg-muted-foreground/15", row.title)} />
            <span className="ml-auto h-3 w-16 shrink-0 rounded bg-muted-foreground/10" />
            <span className="h-3 w-6 shrink-0 rounded bg-muted-foreground/10" />
          </div>
        ))}
      </div>
    </div>
  );
}

export function CapyEmptyState({
  icon,
  title,
  description,
  children,
}: {
  icon?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="flex min-h-56 flex-col items-center justify-center gap-1 px-6 py-10 text-center">
      {icon ? (
        <span className="mb-2 flex size-9 items-center justify-center rounded-lg border border-border bg-card text-muted-foreground shadow-capy-card">
          {icon}
        </span>
      ) : null}
      <p className="text-ui font-medium text-foreground">{title}</p>
      {description ? (
        <p className="max-w-sm text-xs text-balance text-muted-foreground">{description}</p>
      ) : null}
      {children ? (
        <div className="mt-3 flex flex-wrap justify-center gap-1.5">{children}</div>
      ) : null}
    </div>
  );
}

/** A thin notice line inside a list: a tracker that could not be read, a page that failed. */
export function CapyNotice({
  tone = "muted",
  children,
  action,
}: {
  tone?: "muted" | "warning" | "destructive";
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div
      className={cn(
        "flex min-h-9 items-center justify-between gap-3 rounded-md px-3 py-1.5 text-xs",
        tone === "muted" && "text-muted-foreground",
        tone === "warning" && "border border-warning/30 bg-warning-surface text-foreground",
        tone === "destructive" && "text-destructive",
      )}
    >
      <span className="min-w-0">{children}</span>
      {action}
    </div>
  );
}

const FIND_BLOCKER_SELECTOR =
  '[role="dialog"], [role="alertdialog"], [role="menu"], [aria-modal="true"], dialog[open], [data-keybinding-capture]';

/** Cmd/Ctrl+F opens the page's search row instead of the browser's find bar. */
export function useCapyFindShortcut(onFind: () => void, enabled = true) {
  const find = useEffectEvent(onFind);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window keydown listener for the page's find shortcut
  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key.toLowerCase() !== "f" || !(event.metaKey || event.ctrlKey)) return;
      if (event.altKey || event.shiftKey) return;
      if (event.target instanceof Element && event.target.closest(FIND_BLOCKER_SELECTOR)) return;
      event.preventDefault();
      find();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [enabled]);
}

/**
 * The search field row under the header. Each new `focusKey` above zero focuses it; Escape in an
 * empty field closes it (a field holding text clears itself first).
 */
export function CapySearchRow({
  focusKey,
  onClose,
  children,
}: {
  focusKey: number;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses the search input DOM node when the header search button opens it
  useEffect(() => {
    if (focusKey === 0) return;
    const input = ref.current?.querySelector("input");
    input?.focus();
    input?.select();
  }, [focusKey]);
  return (
    <div
      ref={ref}
      className="flex min-w-0"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        if (!(event.target instanceof HTMLInputElement) || event.target.value !== "") return;
        event.stopPropagation();
        onClose();
      }}
    >
      {children}
    </div>
  );
}
