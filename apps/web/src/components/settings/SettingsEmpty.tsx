import type { ReactNode } from "react";

/** Stands where a list would be: what goes here, and the one way to add it. */
export function SettingsEmpty({
  action,
  children,
}: {
  readonly action?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <div
      data-slot="settings-empty"
      className="flex min-h-14 flex-wrap items-center justify-between gap-x-6 gap-y-2 py-3"
    >
      <p className="max-w-xl text-pretty text-sm text-muted-foreground">{children}</p>
      {action}
    </div>
  );
}
