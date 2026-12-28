import { Button as ButtonPrimitive } from "@base-ui/react/button";

import { cn } from "../../lib/utils";

const VARIANTS = {
  outline: "border border-border bg-panel hover:bg-accent",
  primary: "bg-primary text-primary-foreground hover:opacity-90",
  danger: "border border-danger/40 text-danger hover:bg-danger/10",
  ghost: "text-muted-foreground hover:bg-accent hover:text-foreground",
};
const SIZES = { md: "h-8 px-3 text-sm", sm: "h-7 px-2 text-xs", icon: "size-8" };

export interface ButtonProps extends Omit<ButtonPrimitive.Props, "className"> {
  readonly className?: string;
  readonly variant?: keyof typeof VARIANTS;
  readonly size?: keyof typeof SIZES;
}

export function Button({ className, variant = "outline", size = "md", ...props }: ButtonProps) {
  return (
    <ButtonPrimitive
      className={cn(
        "inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-md font-medium whitespace-nowrap outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-3.5",
        VARIANTS[variant],
        SIZES[size],
        className,
      )}
      {...props}
    />
  );
}
