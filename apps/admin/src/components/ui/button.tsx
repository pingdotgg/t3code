import { Button as ButtonPrimitive } from "@base-ui/react/button";

import { cn } from "../../lib/utils";

const RAISED =
  "border-input bg-popover text-foreground shadow-xs/5 not-dark:bg-clip-padding not-disabled:not-active:not-data-pressed:before:shadow-[0_1px_--theme(--color-black/4%)] dark:bg-input/32 dark:not-disabled:not-active:not-data-pressed:before:shadow-[0_-1px_--theme(--color-white/6%)] [:disabled,:active,[data-pressed]]:shadow-none";
const SOLID =
  "bg-clip-padding shadow-xs not-disabled:inset-shadow-[0_1px_--theme(--color-white/16%)] [:active,[data-pressed]]:inset-shadow-[0_1px_--theme(--color-black/8%)] [:disabled,:active,[data-pressed]]:shadow-none";

const VARIANTS = {
  outline: `${RAISED} [&_svg]:text-muted-foreground [:hover,[data-pressed]]:bg-accent/50 dark:[:hover,[data-pressed]]:bg-input/64`,
  primary: `${SOLID} border-primary bg-primary text-primary-foreground shadow-primary/24 focus-visible:ring-primary-foreground focus-visible:ring-offset-ring [:hover,[data-pressed]]:bg-primary/90`,
  danger: `${RAISED} text-destructive-foreground [:hover,[data-pressed]]:border-destructive/32 [:hover,[data-pressed]]:bg-destructive/4`,
  destructive: `${SOLID} border-destructive bg-destructive text-white shadow-destructive/24 [:hover,[data-pressed]]:bg-destructive/90`,
  ghost:
    "border-transparent text-muted-foreground [:hover,[data-pressed]]:bg-accent [:hover,[data-pressed]]:text-foreground",
};
const SIZES = {
  md: "h-9 gap-2 px-[calc(--spacing(3)-1px)] text-base sm:h-8 sm:text-sm [&_svg]:size-4",
  sm: "h-7 gap-1.5 rounded-md px-[calc(--spacing(2)-1px)] text-xs before:rounded-[calc(var(--radius-md)-1px)] [&_svg]:size-3.5",
  icon: "size-9 sm:size-8 [&_svg]:size-4",
};

export interface ButtonProps extends Omit<ButtonPrimitive.Props, "className"> {
  readonly className?: string;
  readonly variant?: keyof typeof VARIANTS;
  readonly size?: keyof typeof SIZES;
}

export function Button({ className, variant = "outline", size = "md", ...props }: ButtonProps) {
  return (
    <ButtonPrimitive
      className={cn(
        "relative inline-flex shrink-0 cursor-pointer items-center justify-center rounded-lg border font-medium whitespace-nowrap outline-none transition-[box-shadow,scale] before:pointer-events-none before:absolute before:inset-0 before:rounded-[calc(var(--radius-lg)-1px)] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-64 pointer-coarse:after:absolute pointer-coarse:after:size-full pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 [&_svg]:pointer-events-none [&_svg]:-mx-0.5 [&_svg]:shrink-0 [&:active:not([aria-haspopup])]:scale-[0.97]",
        VARIANTS[variant],
        SIZES[size],
        className,
      )}
      {...props}
    />
  );
}
