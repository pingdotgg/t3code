import type { ReactNode } from "react";

import { Button } from "../ui/button";

/** What can still be connected, kept small under the things in use. */
export function ConnectOptions({
  label,
  options,
}: {
  /** Names the group when a list of connected things stands above it. */
  readonly label?: ReactNode;
  readonly options: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly icon: ReactNode;
    readonly onOpen: () => void;
  }>;
}) {
  return (
    <div className="space-y-2 py-3">
      {label ? <p className="text-xs text-muted-foreground">{label}</p> : null}
      <div className="flex flex-wrap gap-2">
        {options.map((option) => (
          <span key={option.id} data-settings-list-item={option.id} className="flex">
            <Button size="sm" variant="outline" onClick={option.onOpen}>
              {option.icon}
              {option.name}
            </Button>
          </span>
        ))}
      </div>
    </div>
  );
}
