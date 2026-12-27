import { Input as InputPrimitive } from "@base-ui/react/input";
import type { ComponentProps, ReactNode } from "react";

import { cn } from "../../lib/utils";

const CONTROL =
  "w-full min-w-0 rounded-md border border-border bg-background px-2.5 text-sm outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";

export function Input({
  className,
  ...props
}: Omit<InputPrimitive.Props, "className"> & { readonly className?: string }) {
  return <InputPrimitive className={cn(CONTROL, "h-8", className)} {...props} />;
}

export function Textarea({ className, ...props }: ComponentProps<"textarea">) {
  return <textarea className={cn(CONTROL, "min-h-20 resize-y py-1.5", className)} {...props} />;
}

export function Checkbox({
  label,
  ...props
}: Omit<ComponentProps<"input">, "type" | "className"> & { readonly label: ReactNode }) {
  return (
    <label className="flex cursor-pointer items-center gap-2 has-disabled:cursor-default">
      <input type="checkbox" className="size-4 shrink-0 accent-primary" {...props} />
      {label}
    </label>
  );
}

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
    <label className={cn("flex min-w-0 flex-col gap-1 text-xs text-muted-foreground", className)}>
      {label}
      <span className="flex text-foreground">{children}</span>
    </label>
  );
}

/** The name of the thing a form makes or edits, as the API accepts one. */
export function NameField({
  label = "Name",
  name = "name",
  defaultValue,
}: {
  readonly label?: string;
  readonly name?: string;
  readonly defaultValue?: string | undefined;
}) {
  return (
    <Field label={label}>
      <Input
        name={name}
        defaultValue={defaultValue}
        required
        maxLength={100}
        pattern=".*\S.*"
        autoComplete="off"
      />
    </Field>
  );
}
