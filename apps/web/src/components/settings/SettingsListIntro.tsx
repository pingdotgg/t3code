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
    <div className="flex items-center gap-4 py-1">
      <EmptyMedia variant="icon" className="mb-0">
        {icon}
      </EmptyMedia>
      <div>
        <h2 className="text-sm font-medium">{title}</h2>
        <p className="text-sm text-muted-foreground">{description}</p>
      </div>
    </div>
  );
}
