import { T, useGT } from "gt-react";
import { textDirection } from "~/textDirection";

import { Button } from "../ui/button";

/** Tops the composer of a thread a captain runs. What the user writes there goes to the thread. */
export function CaptainWorkerBar(props: {
  readonly captainTitle: string;
  readonly onAsk: () => void;
  /** Absent when the captain cannot give this thread back. */
  readonly onRemove?: (() => void) | undefined;
}) {
  const gt = useGT();
  return (
    <div
      // Its buttons leave a collapsed composer collapsed.
      data-chat-composer-collapsed-controls="true"
      className="flex items-center gap-3 border-b border-border/60 py-1.5 ps-4 pe-1.5 text-sm"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <span
          className="min-w-0 truncate font-medium text-foreground"
          dir={textDirection(props.captainTitle)}
        >
          {props.captainTitle}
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
            aria-label={gt`Remove from captain`}
            onClick={props.onRemove}
          >
            <T context="takes a thread back from its captain">Remove</T>
          </Button>
        )}
        <Button size="xs" variant="ghost-muted" onClick={props.onAsk}>
          <T>Ask the captain</T>
        </Button>
      </span>
    </div>
  );
}
