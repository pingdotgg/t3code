import { useGT } from "gt-react";
import { QuoteIcon } from "lucide-react";
import {
  SELECTION_QUOTE_ATTACHMENT_EVENT,
  type SelectionQuoteAttachment,
} from "~/lib/selectionQuotes";
import { Button } from "../ui/button";

/** Tells the selection toolbar to open its cite composer for this attachment. */
export function quoteSelectionAttachment(
  attachment: Omit<SelectionQuoteAttachment, "element">,
  element: HTMLElement,
) {
  document.dispatchEvent(
    new CustomEvent<SelectionQuoteAttachment>(SELECTION_QUOTE_ATTACHMENT_EVENT, {
      detail: { ...attachment, element },
    }),
  );
}

/** A hover quote icon for an image or file; outside a message it renders nothing on click. */
export function SelectionQuoteButton({
  attachment,
  className,
}: {
  attachment: Omit<SelectionQuoteAttachment, "element">;
  className?: string;
}) {
  const gt = useGT();
  return (
    // The wrapper owns placement and hover reveal; Button owns its own look.
    <span className={className}>
      <Button
        type="button"
        size="icon-xs"
        variant="media-close"
        aria-label={gt`Quote this attachment`}
        title={gt`Quote this attachment in the composer`}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          quoteSelectionAttachment(attachment, event.currentTarget);
        }}
      >
        <QuoteIcon aria-hidden="true" />
      </Button>
    </span>
  );
}
