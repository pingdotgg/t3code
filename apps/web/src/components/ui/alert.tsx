import { cva, type VariantProps } from "class-variance-authority";
import { Children, isValidElement } from "react";
import type * as React from "react";

import { cn } from "~/lib/utils";

// An alert without a title carries its message in the description, so that text is not muted.
const NEUTRAL_CARD =
  "border-border bg-card not-has-data-[slot=alert-title]:[&_[data-slot=alert-description]]:text-card-foreground";

const alertVariants = cva("relative rounded-xl border px-3.5 py-3 text-card-foreground text-sm", {
  defaultVariants: {
    size: "default",
    surface: "default",
    variant: "default",
  },
  variants: {
    size: {
      default: "",
      compact: "px-3 py-2 text-xs [&_[data-slot=alert-description]]:gap-2",
    },
    surface: {
      default: "",
      glass: "alert-glass",
    },
    variant: {
      default: `${NEUTRAL_CARD} [&_svg]:text-muted-foreground`,
      sidebar:
        "rounded-lg border-sidebar-border bg-sidebar-control-surface px-2 py-1.5 text-[11px] leading-4 [&_[data-slot=alert-description]]:block [&_[data-slot=alert-description]]:text-sidebar-muted-foreground",
      error: `${NEUTRAL_CARD} [&_svg]:text-error`,
      info: `${NEUTRAL_CARD} [&_svg]:text-info`,
      success: `${NEUTRAL_CARD} [&_svg]:text-success`,
      warning: `${NEUTRAL_CARD} [&_svg]:text-warning`,
    },
  },
});

function alertChildSlot(child: React.ReactElement): string | undefined {
  const propsSlot = (child.props as Record<string, string | undefined>)["data-slot"];
  if (propsSlot) {
    return propsSlot;
  }

  const type = child.type as { displayName?: string; name?: string };
  switch (type.displayName ?? type.name) {
    case "AlertAction":
      return "alert-action";
    case "AlertTitle":
      return "alert-title";
    case "AlertDescription":
      return "alert-description";
    default:
      return undefined;
  }
}

function Alert({
  className,
  variant,
  size,
  surface,
  controlAlignment = "center",
  children,
  ...props
}: React.ComponentProps<"div"> &
  VariantProps<typeof alertVariants> & {
    controlAlignment?: "center" | "first-line";
  }) {
  const icon: React.ReactNode[] = [];
  const content: React.ReactNode[] = [];
  const action: React.ReactNode[] = [];

  Children.forEach(children, (child) => {
    if (!isValidElement(child)) {
      content.push(child);
      return;
    }
    const slot = alertChildSlot(child);
    if (slot === "alert-action") {
      action.push(child);
    } else if (slot === "alert-title" || slot === "alert-description") {
      content.push(child);
    } else {
      icon.push(child);
    }
  });

  return (
    <div
      className={cn(alertVariants({ size, surface, variant }), className)}
      data-slot="alert"
      data-variant={variant ?? "default"}
      role="alert"
      {...props}
    >
      <div
        className={cn(
          "flex flex-wrap gap-2",
          controlAlignment === "first-line" ? "items-start" : "items-center",
          controlAlignment === "first-line" &&
            action.length > 0 &&
            "min-h-7 pt-1 sm:min-h-6 sm:pt-0.5",
        )}
      >
        {/* max-w-max: in a w-fit alert, a basis wider than short text would wrap the action. */}
        <div className="flex min-w-0 max-w-max grow basis-[min(11.5rem,100%)] items-start gap-2">
          {icon.length > 0 && (
            <div className="flex h-lh w-4 shrink-0 items-center justify-center [&>svg]:size-4">
              {icon}
            </div>
          )}
          {content.length > 0 && (
            <div className="flex min-w-0 grow flex-col gap-0.5">{content}</div>
          )}
        </div>
        {action.length > 0 && (
          <div
            className={cn(
              "ml-auto flex shrink-0 items-center",
              controlAlignment === "first-line" ? "h-lh self-start" : "self-center",
            )}
          >
            {action}
          </div>
        )}
      </div>
    </div>
  );
}

function AlertTitle({ className, ...props }: React.ComponentProps<"div">) {
  return <div className={cn("font-medium", className)} data-slot="alert-title" {...props} />;
}

function AlertDescription({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn("flex flex-col gap-2.5 text-muted-foreground", className)}
      data-slot="alert-description"
      {...props}
    />
  );
}

function AlertAction({ className, ...props }: React.ComponentProps<"div">) {
  return <div className={cn("flex gap-1", className)} data-slot="alert-action" {...props} />;
}

AlertTitle.displayName = "AlertTitle";
AlertDescription.displayName = "AlertDescription";
AlertAction.displayName = "AlertAction";

export { Alert, AlertTitle, AlertDescription, AlertAction };
