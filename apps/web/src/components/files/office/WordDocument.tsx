/* oxlint-disable react/no-array-index-key -- Text spans retain their order within an immutable page. */
/* oxlint-disable react/no-unstable-nested-components -- These callbacks return overlays, and are invoked as render functions. */
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { msg, plural, part, useGT } from "gt-react";
import { Fragment, useEffect, useRef, useState } from "react";
import { m } from "~/i18n/messages";
import { FileSurfaceLoading, selectRenderedContentOnSelectAll } from "../fileSurfaceChrome";
import { OfficePages, type PaintPage } from "./OfficePages";
import { rasterize } from "./vector-pictures";
import { createWorkerClient } from "./worker-rpc";
import {
  layerFont,
  lineHeight,
  type WordMethods,
  type WordPageSize,
  type WordSpan,
  type WordLink,
} from "./word-protocol";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { toastManager } from "~/components/ui/toast";

/** The whole document's copied text for one open document, gathered on its first Copy All. */
type WholeText = {
  readonly engine: Opened["engine"];
  text?: Promise<string>;
  value?: string;
};

type Opened = {
  pages: readonly WordPageSize[];
  paint: PaintPage;
  engine: ReturnType<typeof createWorkerClient<WordMethods>>;
  /** Aborts when this document closes. */
  signal: AbortSignal;
};

export default function WordDocument(props: {
  bytes: ArrayBuffer;
  onDetails: (text: string) => void;
  onError: (cause: unknown) => void;
}) {
  const { onError, bytes, onDetails } = props;
  const [opened, setOpened] = useState<Opened>();
  const scroll = useRef<((index: number, y?: number) => void) | null>(null);
  const whole = useRef<WholeText>(undefined);
  const copies = useRef(0);
  const gt = useGT();
  // The latest followed bookmark; one followed before layout reaches its page is retried once layout finishes.
  const following = useRef<{ request: number; laidOut: boolean; pending?: string | undefined }>({
    request: 0,
    laidOut: false,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Own the document worker and cancel its layout and painting requests when the document changes or unmounts.
  useEffect(() => {
    const controller = new AbortController();
    const bookmarks = following.current;
    bookmarks.request++;
    bookmarks.laidOut = false;
    bookmarks.pending = undefined;
    const worker = new Worker(new URL("./document.worker.ts", import.meta.url), { type: "module" });
    const engine = createWorkerClient<WordMethods>(worker);
    const fail = (error: unknown) => {
      if (!controller.signal.aborted) onError(error);
    };
    worker.addEventListener("error", fail);
    worker.addEventListener("messageerror", fail);
    const buffer = bytes.slice(0);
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
    void engine
      .call("open", { bytes: buffer }, { transfer: [buffer], signal: controller.signal })
      .then(async (first) => {
        if (controller.signal.aborted) return;
        setOpened({ pages: first.pages, paint, engine, signal: controller.signal });
        onDetails(
          first.loading
            ? m(msg`${{ count: String(first.pages.length) }}+ pages`)
            : m(
                msg`${plural(
                  { count: first.pages.length },
                  {
                    one: part`${{ count: first.pages.length }} page`,
                    other: part`${{ count: first.pages.length }} pages`,
                  },
                )}`,
              ),
        );
        bookmarks.laidOut = !first.loading;
        if (!first.loading) return;
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        while (!controller.signal.aborted) {
          const step = await engine.call("layout", undefined, { signal: controller.signal });
          if (!step.done) continue;
          if (step.pages.length > 1000) throw new Error(m(msg("Preview limited to 1,000 pages.")));
          setOpened({ pages: step.pages, paint, engine, signal: controller.signal });
          onDetails(
            m(
              msg`${plural(
                { count: step.pages.length },
                {
                  one: part`${{ count: step.pages.length }} page`,
                  other: part`${{ count: step.pages.length }} pages`,
                },
              )}`,
            ),
          );
          bookmarks.laidOut = true;
          const { pending, request } = bookmarks;
          bookmarks.pending = undefined;
          if (pending === undefined) break;
          const target = await engine.call("bookmark", { name: pending });
          if (target && request === bookmarks.request) scroll.current?.(target.index, target.y);
          break;
        }
      })
      .catch(fail);
    return () => {
      controller.abort();
      engine.close();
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
        if (target && request === bookmarks.request) scroll.current?.(target.index, target.y);
      })
      .catch(onError);
  };
  // Only pages near the viewport mount a text layer, so copying all of it takes the whole text from the worker.
  const gather = async (current: WholeText) => {
    const pages: string[] = [];
    for (let from: number | undefined = 0; from !== undefined;) {
      const batch: WordMethods["copy"]["output"] = await opened.engine.call(
        "copy",
        { from },
        { signal: opened.signal },
      );
      pages.push(...batch.pages);
      from = batch.next;
    }
    return (current.value = pages.join("\n"));
  };
  const wholeText = () => {
    const current =
      whole.current?.engine === opened.engine ? whole.current : { engine: opened.engine };
    whole.current = current;
    if (current.text) return { value: current.value, text: current.text };
    const text = gather(current);
    current.text = text;
    text.catch(() => {
      if (current.text === text) delete current.text;
    });
    return { value: undefined, text };
  };
  const copyAll = async (clipboard: DataTransfer) => {
    const copy = copies.current;
    const { signal } = opened;
    const current = () => copy === copies.current && !signal.aborted;
    const { value, text } = wholeText();
    if (value !== undefined) {
      clipboard.setData("text/plain", value);
      return;
    }
    try {
      if (navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
        // Start the write within the copy gesture while the worker gathers the text; a newer copy cancels it.
        const data = text.then((value) => {
          if (!current()) throw new DOMException("A newer copy replaced this one", "AbortError");
          return new Blob([value], { type: "text/plain" });
        });
        void data.catch(() => undefined);
        try {
          await navigator.clipboard.write([new ClipboardItem({ "text/plain": data })]);
          return;
        } catch {
          // A fresh native copy gesture can write the text if this async write is rejected.
        }
      }
      await text;
      if (current())
        toastManager.add({ type: "info", title: gt`File ready to copy. Press Copy again.` });
    } catch (cause) {
      if (current())
        toastManager.add({
          type: "error",
          title: gt`Could not copy file`,
          description: thrownErrorMessage(cause, m) ?? gt`Try again.`,
        });
    }
  };
  return (
    <div
      tabIndex={-1}
      className="flex min-h-0 flex-1 flex-col outline-none"
      onKeyDown={selectRenderedContentOnSelectAll}
      onCopy={(event) => {
        copies.current += 1;
        const selection = window.getSelection();
        if (!selection?.rangeCount) return;
        const range = selection.getRangeAt(0);
        const all = document.createRange();
        all.selectNodeContents(event.currentTarget);
        if (
          range.compareBoundaryPoints(Range.START_TO_START, all) > 0 ||
          range.compareBoundaryPoints(Range.END_TO_END, all) < 0
        ) {
          return;
        }
        event.preventDefault();
        void copyAll(event.clipboardData);
      }}
    >
      <OfficePages
        pages={opened.pages}
        paint={opened.paint}
        kind="page"
        scrollRef={scroll}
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
