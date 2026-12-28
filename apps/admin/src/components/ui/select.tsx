import { Select as SelectPrimitive } from "@base-ui/react/select";
import { CheckIcon, ChevronDownIcon } from "lucide-react";

import { cn } from "../../lib/utils";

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
    <div className={cn("flex min-w-0 flex-col gap-1", className)}>
      <SelectPrimitive.Root
        items={options}
        name={name}
        value={value}
        defaultValue={defaultValue}
        onValueChange={(next) => onChange?.(next as Value)}
        disabled={disabled}
      >
        <SelectPrimitive.Label
          className={hideLabel ? "sr-only" : "cursor-default text-xs text-muted-foreground"}
        >
          {label}
        </SelectPrimitive.Label>
        <SelectPrimitive.Trigger className="flex h-8 w-full min-w-0 cursor-pointer items-center justify-between gap-2 rounded-md border border-border bg-background pr-2 pl-2.5 text-left text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring data-disabled:pointer-events-none data-disabled:opacity-50">
          <SelectPrimitive.Value
            className="truncate data-placeholder:text-muted-foreground"
            placeholder={placeholder}
          />
          <SelectPrimitive.Icon>
            <ChevronDownIcon aria-hidden className="size-3.5 text-muted-foreground" />
          </SelectPrimitive.Icon>
        </SelectPrimitive.Trigger>
        <SelectPrimitive.Portal>
          <SelectPrimitive.Positioner
            className="z-50 outline-none"
            sideOffset={4}
            alignItemWithTrigger={false}
          >
            <SelectPrimitive.Popup className="max-h-(--available-height) min-w-(--anchor-width) overflow-y-auto rounded-md border border-border bg-panel p-1 text-foreground shadow-lg outline-none">
              <SelectPrimitive.List>
                {options.map((option) => (
                  <SelectPrimitive.Item
                    key={option.value ?? ""}
                    value={option.value}
                    className="grid cursor-default grid-cols-[1rem_1fr] items-center gap-1.5 rounded-sm py-1.5 pr-3 pl-1.5 text-sm outline-none select-none data-highlighted:bg-accent"
                  >
                    <SelectPrimitive.ItemIndicator>
                      <CheckIcon aria-hidden className="size-3.5" />
                    </SelectPrimitive.ItemIndicator>
                    <SelectPrimitive.ItemText className="col-start-2">
                      {option.label}
                    </SelectPrimitive.ItemText>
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
