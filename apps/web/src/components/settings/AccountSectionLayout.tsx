import { useGT } from "gt-react";
import type { ReactNode } from "react";

import { RefreshIcon } from "~/components/ui/refresh-icon";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function AccountSectionRefreshButton({
  disabled = false,
  isPending,
  onClick,
}: {
  readonly disabled?: boolean;
  readonly isPending: boolean;
  readonly onClick: () => void;
}) {
  const gt = useGT();
  const label = gt`Refresh`;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          size="icon-xs"
          variant="ghost-muted"
          disabled={disabled || isPending}
          onClick={onClick}
          aria-label={label}
        >
          <RefreshIcon aria-hidden="true" refreshing={isPending} />
        </Button>
      }
      label={label}
    />
  );
}

export function AccountItemRow({
  children,
  className,
  icon,
  align = "center",
}: {
  readonly children: ReactNode;
  readonly className?: string;
  readonly icon: ReactNode;
  readonly align?: "start" | "center";
}) {
  return (
    <div className={cn("px-3 py-3 sm:px-4", className)}>
      <div className={cn("flex gap-3", align === "start" ? "items-start" : "items-center")}>
        <div
          aria-hidden="true"
          className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted/25 text-muted-foreground"
        >
          {icon}
        </div>
        <div className="min-w-0 flex-1">{children}</div>
      </div>
    </div>
  );
}
