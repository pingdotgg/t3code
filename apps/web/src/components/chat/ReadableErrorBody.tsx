import { useSyncLayout } from "@legendapp/list/react";
import { parseReadableError } from "@t3tools/client-runtime/work-log/presentation";
import { msg, T } from "gt-react";
import { CheckIcon, ChevronDownIcon, ChevronRightIcon, CopyIcon } from "lucide-react";
import { useState } from "react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";

const ERROR_CLIPBOARD_TARGET = {
  target: "error message",
  unavailableMessage: msg("Clipboard API is unavailable while copying error details."),
  failureMessage: msg("Failed to copy error details to the clipboard."),
};

/**
 * Renders a failure message with readable contrast. Short plain errors stay a
 * single line with zero extra chrome; raw gateway, JSON, or multi-line errors
 * show a scannable summary with optional guidance and expandable full details.
 */
export function ReadableErrorBody({
  message,
  className,
}: {
  readonly message: string;
  readonly className?: string;
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const syncLayout = useSyncLayout();
  const { copyToClipboard, isCopied } = useCopyToClipboard({ target: ERROR_CLIPBOARD_TARGET });
  const parsed = parseReadableError(message);

  if (parsed.details === null) {
    return (
      <p
        className={cn(
          "whitespace-pre-wrap break-words text-body text-foreground select-text",
          className,
        )}
      >
        {parsed.summary}
      </p>
    );
  }

  return (
    <div className={cn("min-w-0 space-y-1.5 select-text", className)}>
      <p className="whitespace-pre-wrap break-words text-label text-foreground">{parsed.summary}</p>
      {parsed.guidance ? (
        <p className="whitespace-pre-wrap break-words text-body text-foreground">
          {parsed.guidance}
        </p>
      ) : null}
      <div className="-ms-1.5 flex flex-wrap items-center gap-1 pt-0.5">
        <Button
          type="button"
          variant="ghost-muted"
          size="xs"
          aria-expanded={detailsOpen}
          onClick={() => {
            setDetailsOpen((open) => !open);
            syncLayout();
          }}
        >
          {detailsOpen ? <ChevronDownIcon aria-hidden /> : <ChevronRightIcon aria-hidden />}
          {detailsOpen ? <T>Hide details</T> : <T>Show details</T>}
        </Button>
        <Button
          type="button"
          variant="ghost-muted"
          size="xs"
          onClick={() => copyToClipboard(message, undefined)}
        >
          {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
          {isCopied ? <T>Copied</T> : <T>Copy error</T>}
        </Button>
      </div>
      {detailsOpen ? (
        <div className="surface-well rounded-control p-2.5">
          <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words font-mono text-caption text-foreground select-text">
            {parsed.details}
          </pre>
        </div>
      ) : null}
    </div>
  );
}
