import { isElementOfAnyWindow } from "./ownerWindow";

interface DocumentClicks {
  previous: EventTarget | null;
  latest: EventTarget | null;
}

const clicksByDocument = new WeakMap<Document, DocumentClicks>();

/**
 * Whether a click is a later click of a double click on the same control. The browser's click
 * count alone does not say so: the earlier click may have gone to something that covered the
 * control, such as an open menu's dismiss layer, and then this click is the first one it gets.
 */
export function isRepeatClick(event: {
  readonly detail: number;
  readonly target: EventTarget;
  readonly currentTarget: Element;
}): boolean {
  const doc = event.currentTarget.ownerDocument;
  const clicks = clicksByDocument.get(doc);
  if (clicks === undefined) {
    // Each window has its own document. This click is already past the capture phase, so it
    // is recorded here; a click before the first one on any such control was never a repeat.
    const seen: DocumentClicks = { previous: null, latest: event.target };
    clicksByDocument.set(doc, seen);
    doc.addEventListener(
      "click",
      (click) => {
        seen.previous = seen.latest;
        seen.latest = click.target;
      },
      true,
    );
    return false;
  }
  return (
    event.detail > 1 &&
    isElementOfAnyWindow(clicks.previous) &&
    event.currentTarget.contains(clicks.previous)
  );
}
