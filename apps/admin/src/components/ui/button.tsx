import { Button as ButtonPrimitive } from "@base-ui/react/button";

import { cn } from "../../lib/utils";

export function Button({
  className,
  ...props
}: Omit<ButtonPrimitive.Props, "className"> & { readonly className?: string }) {
  return (
    <ButtonPrimitive
      className={cn(
        "inline-flex h-9 cursor-pointer items-center justify-center gap-2 rounded-md border border-border px-3 text-sm font-medium outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-60 [&_svg]:size-4",
        className,
      )}
      {...props}
    />
  );
}
