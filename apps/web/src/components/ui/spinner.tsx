import { useGT } from "gt-react";
import { LoaderCircleIcon } from "lucide-react";
import { cva, type VariantProps } from "class-variance-authority";
import { observeVisibleAnimation } from "~/lib/visibleAnimation";
import { cn } from "~/lib/utils";

// No default size: inside a Button the parent's svg rule sizes the glyph.
const spinnerVariants = cva("", {
  variants: {
    motion: {
      smooth: "motion-safe:visible-animate-spin",
      stepped: "motion-safe:visible-animate-spin-stepped",
    },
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
  defaultVariants: { motion: "smooth", tone: "current" },
});

function Spinner({
  className,
  motion,
  size,
  tone,
  ...props
}: React.ComponentPropsWithoutRef<typeof LoaderCircleIcon> & VariantProps<typeof spinnerVariants>) {
  const gt = useGT();
  return (
    <LoaderCircleIcon
      aria-label={gt`Loading`}
      ref={observeVisibleAnimation}
      className={cn(spinnerVariants({ motion, size, tone }), className)}
      role="status"
      {...props}
    />
  );
}

export { Spinner };
