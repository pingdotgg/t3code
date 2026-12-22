import { createContext, use, useState, type ReactNode } from "react";
import type { ReplyCatalog, CiteSelection, CiteDispatch } from "~/lib/selectionQuotes";

type MessageText = { readonly text: string };

export const QuoteDockContext = createContext<{
  onCite: CiteSelection;
  host: HTMLDivElement | null;
  mount: (element: HTMLDivElement | null) => void;
  setOverlay: (element: HTMLDivElement | null) => void;
  readMessages: () => readonly MessageText[];
} | null>(null);

export const CitationEditCatalog = createContext<
  (ReplyCatalog & { dispatch: CiteDispatch; sideChatDisabledReason: string | null }) | null
>(null);

export function QuoteDockProvider({
  children,
  onCite,
  setOverlay,
  readMessages,
}: {
  children: ReactNode;
  onCite: CiteSelection;
  setOverlay: (element: HTMLDivElement | null) => void;
  readMessages: () => readonly MessageText[];
}) {
  const [host, mount] = useState<HTMLDivElement | null>(null);
  return (
    <QuoteDockContext value={{ host, mount, setOverlay, readMessages, onCite }}>
      {children}
    </QuoteDockContext>
  );
}

export function QuoteDock() {
  const dock = use(QuoteDockContext);
  return (
    <div
      ref={dock?.mount}
      data-quote-dock=""
      className="peer/quotes absolute inset-x-1.5 bottom-full z-30 group-has-[[data-quick-replies]]:bottom-[calc(100%-2.75rem)] empty:hidden has-[[data-citation-comment-editor]]:[&>[data-pending-quote]]:hidden"
    />
  );
}
