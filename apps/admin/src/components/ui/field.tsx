import { Input as InputPrimitive } from "@base-ui/react/input";
import { CheckIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { cn } from "../../lib/utils";

const CONTROL =
  "relative inline-flex w-full min-w-0 rounded-lg border border-input bg-background text-base text-foreground shadow-xs/5 ring-ring/24 transition-shadow not-dark:bg-clip-padding before:pointer-events-none before:absolute before:inset-0 before:rounded-[calc(var(--radius-lg)-1px)] not-has-disabled:not-has-focus-visible:before:shadow-[0_1px_--theme(--color-black/4%)] has-focus-visible:border-ring has-focus-visible:ring-[3px] has-focus-visible:ring-inset has-autofill:bg-foreground/4 has-disabled:opacity-64 has-[:disabled,:focus-visible]:shadow-none sm:text-sm dark:bg-input/32 dark:not-has-disabled:not-has-focus-visible:before:shadow-[0_-1px_--theme(--color-white/6%)] dark:has-autofill:bg-foreground/8";
const CONTENT =
  "w-full min-w-0 rounded-[inherit] px-[calc(--spacing(3)-1px)] outline-none placeholder:text-muted-foreground";

export function Input({
  className,
  ...props
}: Omit<InputPrimitive.Props, "className"> & { readonly className?: string }) {
  return (
    <span className={CONTROL}>
      <InputPrimitive
        className={cn(
          CONTENT,
          // An endless transition keeps the browser from painting its own autofill color.
          "h-8.5 [transition:background-color_5000000s_ease-in-out_0s] sm:h-7.5",
          className,
        )}
        {...props}
      />
    </span>
  );
}

export function Textarea({ className, ...props }: ComponentProps<"textarea">) {
  return (
    <span className={CONTROL}>
      <textarea
        className={cn(CONTENT, "min-h-20 resize-y py-[calc(--spacing(1.5)-1px)]", className)}
        {...props}
      />
    </span>
  );
}

export function Checkbox({
  label,
  ...props
}: Omit<ComponentProps<"input">, "type" | "className"> & { readonly label: ReactNode }) {
  return (
    <label className="flex cursor-pointer items-start gap-2 has-disabled:cursor-default has-disabled:opacity-64">
      <span className="relative mt-0.5 flex size-4 shrink-0">
        <input
          type="checkbox"
          className="peer size-4 cursor-[inherit] appearance-none rounded-[.25rem] border border-foreground/55 bg-background shadow-xs/5 outline-none checked:border-primary checked:bg-primary focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background dark:not-checked:bg-input/32 forced-colors:appearance-auto"
          {...props}
        />
        <CheckIcon
          aria-hidden
          strokeWidth={3}
          className="pointer-events-none absolute inset-0 m-auto size-3 text-primary-foreground opacity-0 peer-checked:opacity-100 forced-colors:hidden"
        />
      </span>
      {label}
    </label>
  );
}

export const LABEL = "text-base/4.5 font-medium text-foreground sm:text-sm/4";

/** Labels the one input it wraps. A `Select` names itself. */
export function Field({
  label,
  className,
  children,
}: {
  readonly label: string;
  readonly className?: string;
  readonly children: ReactNode;
}) {
  return (
    <label className={cn("flex min-w-0 flex-col gap-2", className)}>
      <span className={LABEL}>{label}</span>
      {children}
    </label>
  );
}

/** The name of the thing a form makes or edits, as the API accepts one. */
export function NameField({
  label = "Name",
  name = "name",
  defaultValue,
  maxLength = 100,
}: {
  readonly label?: string;
  readonly name?: string;
  readonly defaultValue?: string | undefined;
  readonly maxLength?: number;
}) {
  return (
    <Field label={label}>
      <Input
        name={name}
        defaultValue={defaultValue}
        required
        maxLength={maxLength}
        pattern=".*\S.*"
        autoComplete="off"
      />
    </Field>
  );
}
