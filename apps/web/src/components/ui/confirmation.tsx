// shadcn/ui Base UI Confirmation with the base-mira Button (https://ui.shadcn.com/docs/ai-elements/base/confirmation). See shadcn.LICENSE.
import { ShieldQuestionIcon, TerminalIcon } from "lucide-react";
import type { ComponentProps } from "react";
import { Item, ItemMedia } from "./item";
import { SecuritySurface } from "./SecuritySurface";

import { Button as ButtonPrimitive } from "@base-ui/react/button";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "~/lib/utils";

const buttonVariants = cva(
  "group/button inline-flex shrink-0 cursor-pointer items-center justify-center rounded-md border border-transparent bg-clip-padding text-xs/relaxed font-medium whitespace-nowrap transition-colors outline-none select-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/30 active:not-aria-[haspopup]:translate-y-px disabled:pointer-events-none pointer-coarse:min-h-10 pointer-coarse:min-w-10 disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-2 aria-invalid:ring-inset aria-invalid:ring-destructive/20 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground hover:bg-primary/80",
        outline:
          "border-border hover:bg-input/50 hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:bg-input/30",
        ghost:
          "hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:hover:bg-muted/50",
      },
      size: {
        sm: "min-h-6 max-w-full min-w-0 gap-1 px-2 whitespace-normal text-xs/relaxed has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3",
        "icon-sm": "size-6 [&_svg:not([class*='size-'])]:size-3",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "sm",
    },
  },
);

export function ConfirmationAction({
  className,
  variant = "default",
  size = "sm",
  ...props
}: ButtonPrimitive.Props & VariantProps<typeof buttonVariants>) {
  return (
    <ButtonPrimitive
      data-slot="button"
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  );
}

export function Confirmation({
  command,
  children,
  ...props
}: ComponentProps<"div"> & { command: boolean }) {
  const Icon = command ? TerminalIcon : ShieldQuestionIcon;
  return (
    <Item
      variant="outline"
      size="sm"
      render={<SecuritySurface data-confirmation="" unstyled {...props} />}
    >
      <ItemMedia variant="icon">
        <Icon aria-hidden />
      </ItemMedia>
      {children}
    </Item>
  );
}
