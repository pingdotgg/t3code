import { T, useGT } from "gt-react";
import { textDirection } from "~/textDirection";

import { Button } from "../ui/button";
import {
  ReadOnlyComposerBar,
  ReadOnlyComposerLead,
  ReadOnlyComposerStatus,
} from "./ReadOnlyComposerBar";

/** Stands where the composer would in a thread a captain runs: the user talks to the captain. */
export function CaptainWorkerBar(props: {
  readonly captainTitle: string;
  /** The thread waits for the user, who answers in the captain's chat. */
  readonly needsYou: boolean;
  readonly onAsk: () => void;
  /** Absent when the captain cannot give this thread back. */
  readonly onRemove?: (() => void) | undefined;
}) {
  const gt = useGT();
  return (
    <ReadOnlyComposerBar
      actions={
        <span className="flex shrink-0 items-center gap-1.5">
          {props.onRemove === undefined ? null : (
            <Button
              size="sm"
              variant="ghost-muted"
              aria-label={gt`Remove from captain`}
              onClick={props.onRemove}
            >
              <T context="takes a thread back from its captain">Remove</T>
            </Button>
          )}
          <Button size="sm" onClick={props.onAsk}>
            {props.needsYou ? <T>Answer there</T> : <T>Ask the captain</T>}
          </Button>
        </span>
      }
    >
      <ReadOnlyComposerLead>
        <span
          className="min-w-0 truncate font-medium text-foreground"
          dir={textDirection(props.captainTitle)}
        >
          {props.captainTitle}
        </span>
      </ReadOnlyComposerLead>
      <ReadOnlyComposerStatus>
        {props.needsYou ? <T>Has a request for you</T> : <T>Runs this thread</T>}
      </ReadOnlyComposerStatus>
    </ReadOnlyComposerBar>
  );
}
