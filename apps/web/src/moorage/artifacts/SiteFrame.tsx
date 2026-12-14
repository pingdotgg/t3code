/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { ArrowLeftIcon, RotateCwIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { BrowserDocumentFrame } from "~/components/files/BrowserDocumentFrame";
import { FileSurfaceAction } from "~/components/files/fileSurfaceChrome";
import { readSiteMessage, wholePage } from "./site";

interface Visit {
  readonly page: string;
}

const FIRST: Visit = { page: "index.html" };

/** A website made of plain files, open for real: T3 Code's sandboxed frame shows one page at a time. */
export function SiteFrame({
  title,
  onEscape,
}: {
  readonly title: string;
  readonly onEscape: () => void;
}) {
  const [pages, setPages] = useState<ReadonlyArray<Visit>>([FIRST]);
  const [src, setSrc] = useState<{ url: string; page: string } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const visit = pages.at(-1) ?? FIRST;
  const { page } = visit;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- each page's address must be released when the next one opens
  useEffect(() => {
    const html = wholePage(visit.page);
    if (html === null) return;
    const url = URL.createObjectURL(new Blob([html], { type: "text/html;charset=utf-8" }));
    // oxlint-disable-next-line react/set-state-in-effect -- the address exists only once it is made here
    setSrc({ url, page: visit.page });
    return () => URL.revokeObjectURL(url);
  }, [visit]);
  const onMessage = useEffectEvent((event: MessageEvent) => {
    const frames = [...(box.current?.querySelectorAll("iframe") ?? [])];
    if (!frames.some((frame) => frame.contentWindow === event.source)) return;
    const message = readSiteMessage(event.data);
    if (message === "escape") onEscape();
    else if (message && message.page !== page) setPages([...pages, { page: message.page }]);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the pages ask for each other by message
  useEffect(() => {
    const listen = (event: MessageEvent) => onMessage(event);
    window.addEventListener("message", listen);
    return () => window.removeEventListener("message", listen);
  }, []);
  return (
    <div ref={box} className="flex h-[min(70dvh,52rem)] flex-col overflow-hidden rounded-lg border">
      <div className="flex h-9 shrink-0 items-center gap-1 border-b bg-muted px-1">
        <FileSurfaceAction
          label="Back to the page before"
          disabled={pages.length < 2}
          focusableWhenDisabled
          onPress={() => setPages(pages.slice(0, -1))}
        >
          <ArrowLeftIcon className="size-3.5" />
        </FileSurfaceAction>
        <FileSurfaceAction
          label="Load the page again"
          onPress={() => setPages([...pages.slice(0, -1), { page }])}
        >
          <RotateCwIcon className="size-3.5" />
        </FileSurfaceAction>
        <span className="min-w-0 flex-1 truncate px-1 text-xs text-muted-foreground">{page}</span>
      </div>
      {src === null ? null : (
        <BrowserDocumentFrame
          key={src.url}
          src={src.url}
          title={`${title}: ${src.page}`}
          pdf={false}
        />
      )}
    </div>
  );
}
