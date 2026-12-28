import { Select as SelectPrimitive } from "@base-ui/react/select";
import { CheckIcon, ChevronDownIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import { LABEL } from "./field";

export interface SelectOption<Value> {
  readonly value: Value;
  readonly label: string;
}

/**
 * `null` is a choice only when an option carries it; otherwise it shows the placeholder.
 * Give it a `value` and `onChange`, or a `name` and `defaultValue` to be read from its form, where
 * `null` is an empty string.
 */
export function Select<Value extends string | null>({
  label,
  hideLabel = false,
  placeholder,
  options,
  value,
  onChange,
  name,
  defaultValue,
  disabled = false,
  className,
}: {
  readonly label: string;
  readonly hideLabel?: boolean;
  readonly placeholder?: string;
  readonly options: ReadonlyArray<SelectOption<Value>>;
  readonly value?: Value | null;
  readonly onChange?: (value: Value) => void;
  readonly name?: string;
  readonly defaultValue?: Value;
  readonly disabled?: boolean;
  readonly className?: string;
}) {
  return (
    <div className={cn("flex min-w-0 flex-col gap-2", className)}>
      <SelectPrimitive.Root
        items={options}
        name={name}
        value={value}
        defaultValue={defaultValue}
        onValueChange={(next) => onChange?.(next as Value)}
        disabled={disabled}
      >
        <SelectPrimitive.Label className={hideLabel ? "sr-only" : cn(LABEL, "cursor-default")}>
          {label}
        </SelectPrimitive.Label>
        <SelectPrimitive.Trigger className="relative inline-flex min-h-9 w-full min-w-0 cursor-pointer items-center justify-between gap-2 rounded-lg border border-input bg-background px-[calc(--spacing(3)-1px)] text-left text-base text-foreground shadow-xs/5 ring-ring/24 outline-none transition-[color,box-shadow,background-color] select-none not-dark:bg-clip-padding before:pointer-events-none before:absolute before:inset-0 before:rounded-[calc(var(--radius-lg)-1px)] not-data-disabled:not-focus-visible:not-data-pressed:before:shadow-[0_1px_--theme(--color-black/4%)] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-inset data-disabled:pointer-events-none data-disabled:opacity-64 pointer-coarse:after:absolute pointer-coarse:after:size-full pointer-coarse:after:min-h-11 sm:min-h-8 sm:text-sm dark:bg-input/32 dark:not-data-disabled:not-focus-visible:not-data-pressed:before:shadow-[0_-1px_--theme(--color-white/6%)] [[data-disabled],:focus-visible,[data-pressed]]:shadow-none">
          <SelectPrimitive.Value
            className="truncate data-placeholder:text-muted-foreground"
            placeholder={placeholder}
          />
          <SelectPrimitive.Icon>
            <ChevronDownIcon aria-hidden className="-me-1 size-3.5 text-muted-foreground" />
          </SelectPrimitive.Icon>
        </SelectPrimitive.Trigger>
        <SelectPrimitive.Portal>
          <SelectPrimitive.Positioner
            className="z-[130] outline-none select-none"
            sideOffset={4}
            alignItemWithTrigger={false}
          >
            <SelectPrimitive.Popup className="dropdown-glass max-h-(--available-height) min-w-(--anchor-width) overflow-y-auto rounded-lg p-1 text-foreground shadow-[0_16px_40px_-18px_rgb(0_0_0/55%)] outline-none dark:shadow-[0_18px_44px_-18px_rgb(0_0_0/80%)]">
              <SelectPrimitive.List>
                {options.map((option) => (
                  <SelectPrimitive.Item
                    key={option.value ?? ""}
                    value={option.value}
                    className="flex min-h-8 cursor-pointer items-center gap-3 rounded-sm px-2 py-1 text-base outline-none data-highlighted:bg-accent data-highlighted:text-accent-foreground data-selected:bg-foreground/8 sm:min-h-7 sm:text-sm forced-colors:data-highlighted:bg-[Highlight]"
                  >
                    <SelectPrimitive.ItemText className="min-w-0 flex-1">
                      {option.label}
                    </SelectPrimitive.ItemText>
                    <SelectPrimitive.ItemIndicator>
                      <CheckIcon aria-hidden className="size-3.5" />
                    </SelectPrimitive.ItemIndicator>
                  </SelectPrimitive.Item>
                ))}
              </SelectPrimitive.List>
            </SelectPrimitive.Popup>
          </SelectPrimitive.Positioner>
        </SelectPrimitive.Portal>
      </SelectPrimitive.Root>
    </div>
  );
}
