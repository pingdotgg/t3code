import { CircleAlertIcon, InfoIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { cn } from "../../lib/utils";

const TONE_CLASS_NAMES = {
  neutral: "text-muted-foreground",
  warning: "text-warning",
  danger: "text-destructive",
} as const;

/** Every notice inside settings. Its icon carries the color, and the words stay readable. */
export function SettingsNote({
  tone = "neutral",
  title,
  action,
  children,
  className,
  ...props
}: Omit<ComponentProps<"div">, "title"> & {
  readonly tone?: keyof typeof TONE_CLASS_NAMES;
  readonly title?: ReactNode;
  readonly action?: ReactNode;
}) {
  const Icon = tone === "neutral" ? InfoIcon : CircleAlertIcon;
  return (
    <div
      data-slot="settings-note"
      role={tone === "danger" ? "alert" : "note"}
      {...props}
      className={cn(
        "flex flex-wrap gap-x-3 gap-y-2 rounded-lg bg-foreground/[0.04] px-3 py-2.5 text-xs sm:px-4",
        action && !title ? "items-center" : "items-start",
        className,
      )}
    >
      <Icon aria-hidden className={cn("mt-px size-3.5 shrink-0", TONE_CLASS_NAMES[tone])} />
      <div className="min-w-48 flex-1 space-y-1 text-muted-foreground [overflow-wrap:anywhere]">
        {title ? <p className="font-medium text-foreground">{title}</p> : null}
        {children}
      </div>
      {action ? <div className="flex shrink-0 items-center gap-2">{action}</div> : null}
    </div>
  );
}
