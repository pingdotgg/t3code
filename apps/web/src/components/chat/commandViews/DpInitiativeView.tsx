import type { DpInitiativeView as InitiativeViewModel } from "@t3tools/shared/commandViews/types";
import { useGT } from "gt-react";
import type { ComponentProps } from "react";

import { Badge } from "../../ui/badge";

type BadgeVariant = NonNullable<ComponentProps<typeof Badge>["variant"]>;

function partStatusVariant(status: string): BadgeVariant {
  switch (status) {
    case "merged":
    case "done":
      return "success";
    case "failed":
    case "blocked":
      return "error";
    case "planned":
    case "specced":
    case "briefed":
      return "secondary";
    default:
      return "info";
  }
}

export function DpInitiativeView({ view }: { readonly view: InitiativeViewModel }) {
  const gt = useGT();
  return (
    <div className="space-y-1.5">
      <div className="flex min-w-0 items-baseline gap-2">
        <span className="shrink-0 font-mono text-muted-foreground">{view.slug}</span>
        <span className="min-w-0 truncate text-sm font-medium text-foreground">{view.title}</span>
        {view.closed ? <Badge variant="secondary">{gt("Closed")}</Badge> : null}
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-muted-foreground">
        {view.currentWave === undefined ? null : (
          <span>
            {gt("Wave {wave} of {total}", { wave: view.currentWave, total: view.waveCount })}
          </span>
        )}
        {view.currentWave !== undefined && view.partCount > 0 ? (
          <span aria-hidden className="text-muted-foreground/60">
            ·
          </span>
        ) : null}
        {view.partCount > 0 ? (
          <span>
            {gt("{merged} of {total} parts merged", {
              merged: view.mergedPartCount,
              total: view.partCount,
            })}
          </span>
        ) : null}
      </div>
      {view.parts.length > 0 ? (
        <ul className="flex flex-col pt-1">
          {view.parts.map((part) => (
            <li key={part.id} className="flex min-h-7 min-w-0 items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-foreground/90">{part.title}</span>
              <span className="w-14 shrink-0 text-muted-foreground">
                {gt("Wave {wave}", { wave: part.wave })}
              </span>
              <span className="flex w-20 shrink-0 justify-end">
                <Badge variant={partStatusVariant(part.status)}>{part.status}</Badge>
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
