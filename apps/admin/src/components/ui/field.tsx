import { Input as InputPrimitive } from "@base-ui/react/input";
import type { ReactNode } from "react";

import { cn } from "../../lib/utils";

export function Input({
  className,
  ...props
}: Omit<InputPrimitive.Props, "className"> & { readonly className?: string }) {
  return (
    <InputPrimitive
      className={cn(
        "h-8 w-full min-w-0 rounded-md border border-border bg-background px-2.5 text-sm outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
        className,
      )}
      {...props}
    />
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
