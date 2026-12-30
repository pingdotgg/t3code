import type { ReactNode } from "react";

import { cn } from "~/lib/utils";

export function PickerRowContent({
  icon,
  title,
  description,
  className,
  variant = "default",
}: {
  icon?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  className?: string;
  variant?: "default" | "palette";
}) {
  const hasIcon = icon !== undefined && icon !== null && typeof icon !== "boolean";
  return (
    <span
      className={cn(
        "grid min-w-0 flex-1 grid-cols-[auto_minmax(0,1fr)] items-center",
        hasIcon && "gap-x-2",
        className,
      )}
    >
      {hasIcon ? <span className="flex min-h-5 items-center">{icon}</span> : null}
      <span
        className={cn(
          "col-start-2 flex min-w-0 items-center gap-1.5",
          variant === "palette" && "text-sm text-foreground",
        )}
      >
        {title}
      </span>
      {description ? (
        <span className="col-start-2 flex min-w-0 flex-col">{description}</span>
      ) : null}
    </span>
  );
}
