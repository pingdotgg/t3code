import { T, useGT } from "gt-react";
import { CheckIcon } from "lucide-react";
import { useRef, useState } from "react";

import { cn } from "~/lib/utils";

import { Button } from "../ui/button";

/** What a settings field's change handler returns: `true` once saved, nothing when it saves nothing. */
export type SaveResult = void | Promise<boolean>;
export type SaveStatus = "idle" | "saving" | "saved" | "failed";

const SAVED_MARK_MS = 2_000;

/** Follows a field's latest save. Pass each change's result to `track`, and `status` to `SaveMark`. */
export function useSaveFeedback() {
  const latest = useRef(0);
  const [status, setStatus] = useState<SaveStatus>("idle");
  const track = (result: SaveResult) => {
    const attempt = ++latest.current;
    const settle = (next: SaveStatus) => {
      if (latest.current === attempt) setStatus(next);
    };
    if (!(result instanceof Promise)) {
      settle("idle");
      return;
    }
    settle("saving");
    void result
      .catch(() => false)
      .then((saved) => {
        settle(saved ? "saved" : "failed");
        if (saved) setTimeout(() => settle("idle"), SAVED_MARK_MS);
      });
  };
  return { status, track };
}

/** Shows a save's outcome right after a field's title, taking no space so nothing moves. */
export function SaveMark({
  status,
  onRetry,
}: {
  readonly status: SaveStatus;
  /** Offered after a failure when the field still holds the unsaved value. */
  readonly onRetry?: (() => void) | undefined;
}) {
  const gt = useGT();
  return (
    <span className="relative inline-block h-5 w-0 align-top font-normal">
      <span role="status" className="sr-only">
        {status === "saved" ? gt`Saved` : status === "failed" ? gt`Not saved` : null}
      </span>
      <span className="absolute inset-y-0 start-2 inline-flex items-center gap-1.5 whitespace-nowrap text-xs">
        {status === "failed" ? (
          <>
            <span aria-hidden className="text-destructive">
              <T>Not saved</T>
            </span>
            {onRetry ? (
              <Button size="micro" variant="outline" onClick={onRetry}>
                <T>Try again</T>
              </Button>
            ) : null}
          </>
        ) : status === "saving" ? (
          // Most saves finish before this appears.
          <span
            aria-hidden
            className="text-muted-foreground transition-opacity delay-400 duration-(--motion-duration-fast) ease-out starting:opacity-0 motion-reduce:transition-none"
          >
            <T>Saving…</T>
          </span>
        ) : (
          <span
            aria-hidden
            className={cn(
              "inline-flex items-center gap-1 text-muted-foreground transition-opacity duration-(--motion-duration-base) ease-out",
              status !== "saved" &&
                "invisible opacity-0 transition-[opacity,visibility] motion-reduce:transition-none",
            )}
          >
            <CheckIcon className="size-3" />
            <T>Saved</T>
          </span>
        )}
      </span>
    </span>
  );
}
