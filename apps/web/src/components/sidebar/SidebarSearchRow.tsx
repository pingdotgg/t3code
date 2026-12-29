import { SearchIcon, XIcon } from "lucide-react";
import type {
  ComponentProps,
  KeyboardEvent as ReactKeyboardEvent,
  ReactNode,
  RefObject,
} from "react";

import { Button } from "../ui/button";
import { SidebarInput } from "../ui/sidebar";

export interface SidebarSearchRowProps {
  readonly inputRef?: RefObject<HTMLInputElement | null>;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly onKeyDown?: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
  readonly onClear?: () => void;
  readonly placeholder: string;
  readonly ariaLabel: string;
  readonly clearAriaLabel: string;
  readonly trailing?: ReactNode;
  readonly actions?: ReactNode;
  readonly inputProps?: Omit<
    ComponentProps<typeof SidebarInput>,
    | "ref"
    | "nativeInput"
    | "type"
    | "value"
    | "onChange"
    | "onKeyDown"
    | "placeholder"
    | "aria-label"
    | "className"
  >;
}

/** Shared Zone 3 search and action row with fixed geometry across Code, Messaging, and Bots. */
export function SidebarSearchRow({
  inputRef,
  value,
  onChange,
  onKeyDown,
  onClear,
  placeholder,
  ariaLabel,
  clearAriaLabel,
  trailing,
  actions,
  inputProps,
}: SidebarSearchRowProps) {
  const hasQuery = value.trim().length > 0;

  return (
    <div
      data-sidebar-zone="search"
      className="isolate mt-1.5 flex h-8 shrink-0 items-center gap-1.5 md:mb-1"
    >
      <div className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg bg-card px-2 py-1.5 text-sm font-medium text-sidebar-muted-foreground ring-1 ring-inset ring-sidebar-border hover:text-sidebar-foreground hover:ring-sidebar-foreground/20 focus-within:text-sidebar-foreground focus-within:ring-2 focus-within:ring-ring motion-safe:transition-[box-shadow,color] dark:bg-sidebar-control-surface">
        <SearchIcon className="size-4 shrink-0 text-(--sidebar-icon-color)" />
        <SidebarInput
          ref={inputRef}
          nativeInput
          type="search"
          data-sidebar-search-input=""
          value={value}
          onChange={(event) => onChange(event.currentTarget.value)}
          onKeyDown={onKeyDown}
          placeholder={placeholder}
          aria-label={ariaLabel}
          className="min-w-0 flex-1"
          {...inputProps}
        />
        {trailing}
        {hasQuery ? (
          <Button
            type="button"
            size="icon-micro"
            variant="ghost-muted"
            className="shrink-0"
            aria-label={clearAriaLabel}
            onClick={() => {
              if (onClear) onClear();
              else onChange("");
              inputRef?.current?.focus();
            }}
          >
            <XIcon className="size-3" />
          </Button>
        ) : null}
      </div>
      {actions ? <div className="flex shrink-0 items-center gap-0.5">{actions}</div> : null}
    </div>
  );
}
