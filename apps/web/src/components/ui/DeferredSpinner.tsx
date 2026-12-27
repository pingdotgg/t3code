// Inspired by stablyai/orca (https://github.com/stablyai/orca), MIT License.
import { cva, type VariantProps } from "class-variance-authority";
import { useGT } from "gt-react";
import { LoaderCircleIcon } from "lucide-react";
import type { ComponentPropsWithoutRef } from "react";
import { useDelayedStatus } from "../../hooks/useDelayedStatus";
import { cn } from "~/lib/utils";

const deferredIndicatorVariants = cva("shrink-0 animate-none opacity-80", {
  variants: {
    size: {
      xs: "size-3",
      sm: "size-3.5",
      md: "size-4",
      lg: "size-5",
    },
    tone: {
      current: "",
      muted: "text-muted-foreground",
    },
  },
  defaultVariants: { tone: "current" },
});

export function DeferredSpinner({
  delayMs = 200,
  size,
  tone,
  className,
  ...props
}: ComponentPropsWithoutRef<typeof LoaderCircleIcon> &
  VariantProps<typeof deferredIndicatorVariants> & { readonly delayMs?: number }) {
  const gt = useGT();
  const visible = useDelayedStatus("spinner", true, delayMs);
  return visible ? (
    <LoaderCircleIcon
      aria-label={gt`Loading`}
      className={cn(deferredIndicatorVariants({ size, tone }), className)}
      role="status"
      {...props}
    />
  ) : null;
}
