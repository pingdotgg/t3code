import { T, useGT } from "gt-react";
import { textDirection } from "~/textDirection";

import { Button } from "../ui/button";

/** Tops the composer of a thread a lead runs. What the user writes there goes to the thread. */
export function LeadWorkerBar(props: {
  readonly leadTitle: string;
  readonly onAsk: () => void;
  /** Absent when the lead cannot give this thread back. */
  readonly onRemove?: (() => void) | undefined;
}) {
  const gt = useGT();
  return (
    <div className="flex items-center gap-3 border-b border-border/60 py-1.5 ps-4 pe-1.5 text-sm">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <span
          className="min-w-0 truncate font-medium text-foreground"
          dir={textDirection(props.leadTitle)}
        >
          {props.leadTitle}
        </span>
        <span className="shrink-0 text-muted-foreground @max-[560px]/composer-surface:hidden">
          <T>Runs this thread</T>
        </span>
      </div>
      <span className="flex shrink-0 items-center gap-1">
        {props.onRemove === undefined ? null : (
          <Button
            size="xs"
            variant="ghost-muted"
            aria-label={gt`Remove from lead`}
            onClick={props.onRemove}
          >
            <T context="takes a thread back from its lead">Remove</T>
          </Button>
        )}
        <Button size="xs" variant="ghost-muted" onClick={props.onAsk}>
          <T>Ask the lead</T>
        </Button>
      </span>
    </div>
  );
}
