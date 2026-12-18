/* oxlint-disable react/no-array-index-key -- Text spans retain their order within an immutable page. */
/* oxlint-disable react/no-unstable-nested-components -- These callbacks return overlays, and are invoked as render functions. */
import { useMessages, msg, plural, part } from "gt-react";
import { useEffectEvent, Fragment, useContext, useEffect, useRef, useState } from "react";

import { FileSurfaceLoading, selectRenderedContentOnSelectAll } from "../fileSurfaceChrome";
import { PreviewPositionKey } from "../previewPosition";
import { OfficePages, type PaintPage } from "./OfficePages";
import { rasterize } from "./vector-pictures";
import { createWorkerClient } from "./worker-rpc";
import { keptDocuments } from "./keptDocuments";
import {
  layerFont,
  lineHeight,
  type WordMethods,
  type WordPageSize,
  type WordSpan,
  type WordLink,
} from "./word-protocol";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";

type Engine = ReturnType<typeof createWorkerClient<WordMethods>>;

type Opened = {
  pages: readonly WordPageSize[];
  paint: PaintPage;
  engine: Engine;
};

/** A document worker and how far it has laid out the document it holds. */
type Session = {
  readonly bytes: ArrayBuffer;
  readonly engine: Engine;
  readonly paint: PaintPage;
  /** Set once the document opened. */
  pages?: readonly WordPageSize[];
  laidOut: boolean;
  /** Reports a worker failure to the viewer showing the document. */
  fail: (error: unknown) => void;
};

const keptSessions = keptDocuments<Session>((session) => session.engine.close());

function openSession(bytes: ArrayBuffer): Session {
  const worker = new Worker(new URL("./document.worker.ts", import.meta.url), { type: "module" });
  const engine = createWorkerClient<WordMethods>(worker);
  const paint = async (
    index: number,
    canvas: HTMLCanvasElement,
    scale: number,
    signal: AbortSignal,
    again = false,
  ): Promise<void> => {
    const painted = await engine.call(
      "paint",
      { index, scale, ratio: window.devicePixelRatio || 1 },
      { key: `paint:${index}`, signal },
    );
    void engine
      .call("build", { index: index + 1 }, { key: "build", signal })
      .catch(() => undefined);
    if (!painted) return;
    const context = canvas.getContext("bitmaprenderer");
    if (!context || signal.aborted) {
      painted.bitmap.close();
      return;
    }
    canvas.width = painted.bitmap.width;
    canvas.height = painted.bitmap.height;
    context.transferFromImageBitmap(painted.bitmap);
    if (again || !painted.vectors.length) return;
    const bitmaps = await Promise.all(painted.vectors.map(rasterize));
    if (signal.aborted) {
      bitmaps.forEach((value) => value.bitmap?.close());
      return;
    }
    await engine.call("vectors", bitmaps, {
      transfer: bitmaps.flatMap((value) => (value.bitmap ? [value.bitmap] : [])),
      signal,
    });
    if (!signal.aborted) await paint(index, canvas, scale, signal, true);
  };
  const session: Session = { bytes, engine, paint, laidOut: false, fail: () => undefined };
  worker.addEventListener("error", (error) => session.fail(error));
  worker.addEventListener("messageerror", (error) => session.fail(error));
  return session;
}

export default function WordDocument(props: {
  bytes: ArrayBuffer;
  onDetails: (text: string) => void;
  onError: (cause: unknown) => void;
}) {
  const m = useMessages();
  const readMessages = useEffectEvent(() => m);
  const { onError, bytes, onDetails } = props;
  const [opened, setOpened] = useState<Opened>();
  const positionKey = useContext(PreviewPositionKey);
  const scroll = useRef<((index: number, y?: number) => void) | null>(null);
  const view = useRef<HTMLDivElement>(null);
  // The latest followed bookmark; one followed before layout reaches its page is retried once layout finishes,
  // unless the reader moves from where they followed it (`top`), even if they later return there.
  const following = useRef<{
    request: number;
    laidOut: boolean;
    pending?: string | undefined;
    top?: number | undefined;
  }>({ request: 0, laidOut: false });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Own the document worker and cancel its layout and painting requests when the document changes or unmounts.
  useEffect(() => {
    const controller = new AbortController();
    const bookmarks = following.current;
    bookmarks.request++;
    bookmarks.laidOut = false;
    bookmarks.pending = undefined;
    const session = keptSessions.take((kept) => kept.bytes === bytes) ?? openSession(bytes);
    let failed = false;
    const fail = (error: unknown) => {
      failed = true;
      if (!controller.signal.aborted) onError(error);
    };
    session.fail = fail;
    const { engine, paint } = session;
    const show = (pages: readonly WordPageSize[], loading: boolean) => {
      setOpened({ pages, paint, engine });
      onDetails(
        loading
          ? readMessages()(msg`${{ count: String(pages.length) }}+ pages`)
          : readMessages()(
              msg`${plural(
                { count: pages.length },
                {
                  one: part`${{ count: pages.length }} page`,
                  other: part`${{ count: pages.length }} pages`,
                },
              )}`,
            ),
      );
      bookmarks.laidOut = !loading;
    };
    void (async () => {
      if (!session.pages) {
        const buffer = bytes.slice(0);
        const first = await engine.call(
          "open",
          { bytes: buffer },
          { transfer: [buffer], signal: controller.signal },
        );
        session.pages = first.pages;
        session.laidOut = !first.loading;
      }
      if (controller.signal.aborted) return;
      show(session.pages, !session.laidOut);
      if (session.laidOut) return;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      while (!controller.signal.aborted) {
        const step = await engine.call("layout", undefined, { signal: controller.signal });
        if (!step.done) continue;
        if (step.pages.length > 1000)
          throw new Error(readMessages()(msg("Preview limited to 1,000 pages.")));
        session.pages = step.pages;
        session.laidOut = true;
        show(step.pages, false);
        const { pending, request } = bookmarks;
        bookmarks.pending = undefined;
        if (pending === undefined) break;
        const target = await engine.call("bookmark", { name: pending });
        if (target && request === bookmarks.request && bookmarks.top === scrollTop(view.current))
          scroll.current?.(target.index, target.y);
        break;
      }
    })().catch(fail);
    return () => {
      controller.abort();
      if (session.pages && !failed) keptSessions.keep(session);
      else engine.close();
    };
  }, [bytes, onDetails, onError]);
  if (!opened) return <FileSurfaceLoading />;
  const follow = (link: WordLink) => {
    if (link.kind === "external") {
      window.open(link.url, "_blank", "noopener,noreferrer");
      return;
    }
    const bookmarks = following.current;
    const request = ++bookmarks.request;
    bookmarks.pending = undefined;
    bookmarks.top = scrollTop(view.current);
    const find = () => opened.engine.call("bookmark", { name: link.bookmark });
    const laidOut = bookmarks.laidOut;
    void find()
      .then(async (found) => {
        if (request !== bookmarks.request) return;
        if (!found && !bookmarks.laidOut) {
          bookmarks.pending = link.bookmark;
          return;
        }
        // Layout finished while this lookup waited, so the destination may be laid out now.
        const target = found ?? (laidOut ? undefined : await find());
        if (target && request === bookmarks.request && bookmarks.top === scrollTop(view.current))
          scroll.current?.(target.index, target.y);
      })
      .catch(onError);
  };
  // Scroll events reach this capture listener from the pages scroller, including native scrollbar drags.
  const cancelFollowingOnMove = () => {
    const bookmarks = following.current;
    if (scrollTop(view.current) === bookmarks.top) return;
    bookmarks.request++;
    bookmarks.pending = undefined;
  };
  return (
    <div
      ref={view}
      tabIndex={-1}
      className="flex min-h-0 flex-1 flex-col outline-none"
      onKeyDown={selectRenderedContentOnSelectAll}
      onScrollCapture={cancelFollowingOnMove}
    >
      <OfficePages
        pages={opened.pages}
        paint={opened.paint}
        kind="page"
        scrollRef={scroll}
        positionKey={positionKey}
        onError={onError}
        overlay={(index) => (
          <WordTextLayer
            engine={opened.engine}
            index={index}
            page={opened.pages[index]}
            follow={follow}
          />
        )}
      />
    </div>
  );
}

const scrollTop = (view: HTMLElement | null) =>
  view?.querySelector("[data-office-pages]")?.scrollTop;

function WordTextLayer(props: {
  engine: Opened["engine"];
  index: number;
  page: WordPageSize | undefined;
  follow: (link: WordLink) => void;
}) {
  const { engine, index, page, follow } = props;
  const [spans, setSpans] = useState<readonly WordSpan[]>([]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Request selectable text from the document worker and cancel the request when its page leaves the viewport.
  useEffect(() => {
    if (!page) return;
    const controller = new AbortController();
    void engine
      .call("text", { index: index }, { signal: controller.signal })
      .then(setSpans)
      .catch(() => undefined);
    return () => controller.abort();
  }, [engine, index, page]);
  return (
    <div
      className="absolute inset-0 select-text overflow-hidden whitespace-pre text-transparent selection:bg-primary/30 selection:text-transparent"
      style={{ containerType: "inline-size", fontFamily: layerFont, fontSize: 0, lineHeight }}
    >
      {spans.map((span, index) => {
        const text = (
          <span
            dir={span.dir}
            role={span.link ? "link" : undefined}
            tabIndex={span.link ? 0 : undefined}
            aria-label={span.title}
            className="absolute origin-top-left"
            style={{
              left: `${span.left * 100}%`,
              top: `${span.top * 100}%`,
              fontSize: `${span.size * 100}cqw`,
              transform: span.transform,
              cursor: span.link ? "pointer" : "text",
            }}
            onClick={(event) => {
              if (span.link && event.button === 0 && (getSelection()?.isCollapsed ?? true))
                follow(span.link);
            }}
            onKeyDown={(event) => {
              if (span.link && event.key === "Enter") {
                event.preventDefault();
                follow(span.link);
              }
            }}
          >
            {span.text}
          </span>
        );
        return (
          <Fragment key={index}>
            {span.title ? <SharedTooltipTrigger render={text} label={span.title} /> : text}
            {span.after === "br" ? <br /> : span.after === "tab" ? "\t" : null}
          </Fragment>
        );
      })}
    </div>
  );
}
