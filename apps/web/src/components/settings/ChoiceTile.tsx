import { Radio } from "@base-ui/react/radio";
import { RadioGroup } from "@base-ui/react/radio-group";
import type { ComponentProps, ReactNode } from "react";

import { cn } from "../../lib/utils";

/** Picks one of a few options that need more than a word each. */
export function ChoiceTileGroup<Value extends string>({
  label,
  value,
  onValueChange,
  columns = 2,
  disabled,
  children,
}: {
  readonly label: string;
  readonly value: Value | null;
  readonly onValueChange: (value: Value) => void;
  readonly columns?: 1 | 2 | 3;
  readonly disabled?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <RadioGroup
      aria-label={label}
      value={value}
      disabled={disabled}
      onValueChange={(next) => onValueChange(next as Value)}
      className={cn(
        "grid gap-2",
        columns === 2 && "sm:grid-cols-2",
        columns === 3 && "sm:grid-cols-2 md:grid-cols-3",
      )}
    >
      {children}
    </RadioGroup>
  );
}

export function ChoiceTile({
  value,
  icon,
  title,
  detail,
  disabled,
}: {
  readonly value: string;
  readonly icon?: ReactNode;
  readonly title: ReactNode;
  readonly detail?: ReactNode;
  readonly disabled?: boolean;
}) {
  return (
    <Radio.Root
      value={value}
      disabled={disabled}
      className="flex min-w-0 cursor-pointer items-start gap-3 rounded-lg border border-foreground/10 p-3 text-start outline-none transition-colors hover:bg-foreground/[0.03] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset data-checked:border-foreground/50 data-checked:bg-foreground/[0.04] data-disabled:cursor-not-allowed data-disabled:opacity-64"
    >
      {icon ? (
        <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground [&>svg]:size-4.5">
          {icon}
        </span>
      ) : null}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium text-foreground">{title}</span>
        {detail ? (
          <span className="mt-0.5 block text-pretty text-xs text-muted-foreground">{detail}</span>
        ) : null}
      </span>
    </Radio.Root>
  );
}

/** Looks like a `ChoiceTile`, for a choice that goes straight on to the next step. */
export function ChoiceTileButton({
  icon,
  title,
  detail,
  ...props
}: Omit<ComponentProps<"button">, "title" | "className" | "children" | "type"> & {
  readonly icon?: ReactNode;
  readonly title: ReactNode;
  readonly detail?: ReactNode;
}) {
  return (
    <button
      type="button"
      {...props}
      className="flex min-w-0 cursor-pointer items-center gap-3 rounded-lg border border-foreground/10 p-3 text-start outline-none transition-colors hover:bg-foreground/[0.04] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:cursor-not-allowed disabled:opacity-64"
    >
      {icon ? (
        <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground [&>svg]:size-4.5">
          {icon}
        </span>
      ) : null}
      <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">{title}</span>
      {detail ? <span className="shrink-0 text-xs text-muted-foreground">{detail}</span> : null}
    </button>
  );
}
