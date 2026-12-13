import { AssistantCitation, type ScopedThreadRef } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

interface SelectionReport {
  element: HTMLElement;
  citation: AssistantCitation | null;
  rect?: DOMRect;
  bounds?: DOMRect | undefined;
  placementBounds?: DOMRect | undefined;
  lineComment?: (() => void) | undefined;
}

const listeners = new WeakMap<Document, Set<(report: SelectionReport) => void>>();
const valid = Schema.is(AssistantCitation);

/** Only host adapters can publish a selection. Frames never specify a host action. */
export function reportExternalSelection(report: SelectionReport) {
  for (const listener of listeners.get(report.element.ownerDocument) ?? []) listener(report);
}

export function subscribeExternalSelection(
  viewport: HTMLElement,
  thread: ScopedThreadRef,
  receive: (report: SelectionReport) => void,
) {
  const doc = viewport.ownerDocument;
  const subscribers = listeners.get(doc) ?? new Set<(report: SelectionReport) => void>();
  listeners.set(doc, subscribers);
  const listener = (report: SelectionReport) => {
    const { citation, element, rect } = report;
    if (
      citation &&
      (citation.environmentId !== thread.environmentId || citation.threadId !== thread.threadId)
    )
      return;
    if (citation && (!element.isConnected || !valid(citation) || !rect)) {
      receive({ element, citation: null });
      return;
    }
    receive(report);
  };
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
  };
}
