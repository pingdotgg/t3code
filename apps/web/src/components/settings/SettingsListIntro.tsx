import type { ReactNode } from "react";
import { EmptyMedia } from "../ui/empty";

export function SettingsListIntro({
  icon,
  title,
  description,
}: {
  readonly icon: ReactNode;
  readonly title: string;
  readonly description: string;
}) {
  return (
    <div className="flex items-center gap-5 py-1">
      <div
        aria-hidden
        className="relative grid size-14 shrink-0 place-items-center rounded-xl bg-muted/50"
      >
        <EmptyMedia variant="icon" className="mb-0">
          {icon}
        </EmptyMedia>
      </div>
      <div>
        <h2 className="text-sm font-semibold tracking-tight">{title}</h2>
        <p className="mt-0.5 max-w-prose text-pretty text-xs leading-relaxed text-muted-foreground">
          {description}
        </p>
      </div>
    </div>
  );
}
