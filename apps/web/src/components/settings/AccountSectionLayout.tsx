import { T } from "gt-react";
import type { ReactNode } from "react";

import { RefreshIcon } from "~/components/ui/refresh-icon";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";

export function AccountSectionRefreshButton({
  disabled = false,
  isPending,
  onClick,
}: {
  readonly disabled?: boolean;
  readonly isPending: boolean;
  readonly onClick: () => void;
}) {
  return (
    <Button size="xs" variant="outline" disabled={disabled || isPending} onClick={onClick}>
      <RefreshIcon aria-hidden="true" size="xs" refreshing={isPending} />
      <T>Refresh</T>
    </Button>
  );
}

export function AccountItemRow({
  children,
  className,
  icon,
}: {
  readonly children: ReactNode;
  readonly className?: string;
  readonly icon: ReactNode;
}) {
  return (
    <div className={cn("px-3 py-3 sm:px-4", className)}>
      <div className="flex items-start gap-3">
        <div
          aria-hidden="true"
          className="flex size-8 shrink-0 items-center justify-center rounded-lg border bg-muted/32 text-muted-foreground"
        >
          {icon}
        </div>
        <div className="min-w-0 flex-1">{children}</div>
      </div>
    </div>
  );
}
