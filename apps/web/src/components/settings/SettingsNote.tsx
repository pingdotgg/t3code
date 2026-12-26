import { CircleAlertIcon, InfoIcon } from "lucide-react";
import type { ComponentProps, ComponentType, ReactNode } from "react";

import { cn } from "../../lib/utils";

const TONES = {
  neutral: { frame: "border-border/70", mark: "bg-foreground/6 text-foreground/70" },
  warning: { frame: "border-warning/30", mark: "bg-warning/12 text-warning" },
  danger: { frame: "border-destructive/30", mark: "bg-destructive/10 text-destructive" },
} as const;

/** Every notice inside settings. Its mark carries the color, and the words stay readable. */
export function SettingsNote({
  tone = "neutral",
  icon,
  title,
  action,
  children,
  className,
  ...props
}: Omit<ComponentProps<"div">, "title"> & {
  readonly tone?: keyof typeof TONES;
  /** What the notice is about, in place of the tone's own mark. */
  readonly icon?: ComponentType<{ className?: string }>;
  readonly title?: ReactNode;
  readonly action?: ReactNode;
}) {
  const Icon = icon ?? (tone === "neutral" ? InfoIcon : CircleAlertIcon);
  return (
    <div
      data-slot="settings-note"
      role={tone === "danger" ? "alert" : "note"}
      {...props}
      className={cn(
        "flex flex-wrap items-start gap-x-3 gap-y-2 rounded-xl border bg-foreground/[0.025] p-2.5 text-xs",
        TONES[tone].frame,
        className,
      )}
    >
      <span
        aria-hidden
        className={cn("grid size-7 shrink-0 place-items-center rounded-lg", TONES[tone].mark)}
      >
        <Icon className="size-4" />
      </span>
      <div className="flex min-h-7 min-w-48 flex-1 flex-col justify-center gap-0.5 text-muted-foreground [overflow-wrap:anywhere]">
        {title ? <p className="text-sm font-medium text-foreground">{title}</p> : null}
        {children}
      </div>
      {action ? <div className="flex shrink-0 items-center gap-2 self-center">{action}</div> : null}
    </div>
  );
}
