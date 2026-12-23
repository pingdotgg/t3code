import { useGT } from "gt-react";
import { LoaderCircleIcon } from "lucide-react";
import { cva, type VariantProps } from "class-variance-authority";
import { observeVisibleAnimation } from "~/lib/visibleAnimation";
import { cn } from "~/lib/utils";

// No default size: inside a Button the parent's svg rule sizes the glyph.
const spinnerVariants = cva("", {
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

function Spinner({
  className,
  size,
  tone,
  ...props
}: React.ComponentPropsWithoutRef<"span"> & VariantProps<typeof spinnerVariants>) {
  const gt = useGT();
  return (
    <span
      aria-label={gt`Loading`}
      ref={observeVisibleAnimation}
      className={cn("block size-fit shrink-0 motion-safe:visible-animate-spin", className)}
      role="status"
      {...props}
    >
      <LoaderCircleIcon aria-hidden className={spinnerVariants({ size, tone })} />
    </span>
  );
}

export { Spinner };
