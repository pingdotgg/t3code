import { msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";

import {
  createWorkerClient,
  rasterize,
  scopeSelectAll,
  type Method,
  type VectorBitmap,
  type VectorRequest,
} from "./workerClient.ts";

// apps/web's OfficePages, WordDocument and Presentation as imperative DOM: page canvases painted
// by apps/web's engine workers while near the viewport, released when they leave it.

export type PageSize = {
  readonly width: number;
  readonly height: number;
  readonly background?: string | undefined;
};

type PaintPage = (
  index: number,
  canvas: HTMLCanvasElement,
  scale: number,
  signal: AbortSignal,
  row: HTMLElement,
) => Promise<void>;

export type RendererCallbacks = {
  readonly opened: (details: string) => void;
  readonly details: (details: string) => void;
  readonly page: (index: number, count: number) => void;
  readonly error: (cause: unknown) => void;
};

export type Renderer = {
  readonly scrollTo: (index: number) => void;
  readonly close: () => void;
};

type PageRow = {
  readonly index: number;
  readonly page: PageSize;
  readonly wrapper: HTMLDivElement;
  readonly row: HTMLDivElement;
  readonly canvas: HTMLCanvasElement;
  near: boolean;
  painted: number;
  paint: AbortController | null;
  overlay: (() => void) | null;
};

const make = <K extends keyof HTMLElementTagNameMap>(tag: K, className = "") => {
  const element = document.createElement(tag);
  if (className) element.className = className;
  return element;
};

/**
 * The scroll a page jump made. The caller already chose that page, so its scroll event must not
 * pick one again: a jump clamped at the bottom would read as the last page.
 */
export function pageJumps() {
  let jumpTop: number | undefined;
  return {
    jumped: (before: number, after: number) => {
      if (after !== before) jumpTop = after;
    },
    /** Whether the scroll event at `top` came from the last jump, which it consumes either way. */
    fromJump: (top: number) => {
      const expected = jumpTop;
      jumpTop = undefined;
      return expected !== undefined && Math.abs(top - expected) <= 1;
    },
  };
}

function mountPages(
  parent: HTMLElement,
  options: {
    readonly label: (index: number) => string;
    readonly paint: PaintPage;
    readonly overlay?: (index: number, row: HTMLElement) => () => void;
    readonly footer?: (index: number) => HTMLElement | null;
    readonly onPageChange?: (index: number) => void;
    readonly onError: (cause: unknown) => void;
  },
) {
  const scroller = make(
    "div",
    "relative min-h-0 flex-1 overflow-auto bg-muted/60 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
  );
  // Focusable, so Space and Shift+Space page through it instead of reaching the composer.
  scroller.tabIndex = 0;
  scroller.setAttribute("aria-keyshortcuts", "Space Shift+Space");
  scroller.dataset.officePages = "";
  const column = make("div", "flex flex-col items-center gap-4 py-6");
  scroller.append(column);
  parent.append(scroller);
  let rows: PageRow[] = [];
  let pages: ReadonlyArray<PageSize> = [];
  let width = 0;
  let settledWidth = 0;
  // A thread pop-out's own screen, which may not be the main window's.
  const view = () => scroller.ownerDocument.defaultView ?? window;
  let ratio = view().devicePixelRatio || 1;
  let mounted = 0;
  let batch: ReturnType<typeof setTimeout> | undefined;
  let settle: ReturnType<typeof setTimeout> | undefined;
  // A page laid out or mounted after the request takes the scroll when its row mounts, unless the reader moves first.
  let pendingScroll:
    | { readonly index: number; readonly y: number; readonly top: number }
    | undefined;
  const cancelPendingScroll = () => {
    pendingScroll = undefined;
  };
  scroller.addEventListener("wheel", cancelPendingScroll, { passive: true });
  scroller.addEventListener("pointerdown", cancelPendingScroll);
  scroller.addEventListener("keydown", cancelPendingScroll);

  const scaleOf = (page: PageSize, at: number) => Math.min(1, Math.max(0, at - 48) / page.width);
  const rasterScale = (page: PageSize) => scaleOf(page, settledWidth || width);

  const release = (row: PageRow) => {
    row.paint?.abort();
    row.paint = null;
    row.painted = 0;
    row.overlay?.();
    row.overlay = null;
    row.canvas.width = 0;
    row.canvas.height = 0;
  };

  const paint = (row: PageRow) => {
    const scale = rasterScale(row.page);
    if (!row.near || scale <= 0 || ratio <= 0 || row.painted === scale * ratio) return;
    row.paint?.abort();
    const controller = new AbortController();
    row.paint = controller;
    row.painted = scale * ratio;
    void options
      .paint(row.index, row.canvas, scale, controller.signal, row.row)
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) options.onError(cause);
      });
  };

  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const row = rows.find((item) => item.row === entry.target);
        if (!row || row.near === entry.isIntersecting) continue;
        row.near = entry.isIntersecting;
        if (row.near) {
          row.overlay = options.overlay?.(row.index, row.row) ?? null;
          paint(row);
        } else {
          release(row);
        }
      }
    },
    { root: scroller, rootMargin: "100% 0px" },
  );

  const layout = (row: PageRow) => {
    const scale = scaleOf(row.page, width);
    row.wrapper.style.width = `${row.page.width * scale}px`;
    row.row.style.width = `${row.page.width * scale}px`;
    row.row.style.height = `${row.page.height * scale}px`;
  };

  const jumps = pageJumps();
  const scrollToRow = (row: PageRow, y: number) => {
    const before = scroller.scrollTop;
    scroller.scrollTo({ top: row.wrapper.offsetTop + y * scaleOf(row.page, width) - 24 });
    jumps.jumped(before, scroller.scrollTop);
  };

  const mountRow = (index: number) => {
    const page = pages[index];
    if (!page) return;
    const wrapper = make("div", "flex shrink-0 flex-col gap-3");
    const row = make("div", "relative shrink-0 shadow-md");
    row.setAttribute("role", "group");
    row.setAttribute("aria-label", options.label(index));
    row.style.background = page.background ?? "#fff";
    const canvas = make("canvas", "absolute inset-0 block size-full");
    canvas.setAttribute("aria-hidden", "true");
    row.append(canvas);
    wrapper.append(row);
    const footer = options.footer?.(index);
    if (footer) wrapper.append(footer);
    column.append(wrapper);
    const item: PageRow = {
      index,
      page,
      wrapper,
      row,
      canvas,
      near: false,
      painted: 0,
      paint: null,
      overlay: null,
    };
    rows.push(item);
    layout(item);
    observer.observe(row);
    const pending = pendingScroll;
    if (pending?.index !== index) return;
    pendingScroll = undefined;
    if (scroller.scrollTop === pending.top) scrollToRow(item, pending.y);
  };

  // Rows mount in batches so long documents do not block the window.
  const mountMore = (count: number) => {
    const end = Math.min(pages.length, mounted + count);
    for (let index = mounted; index < end; index += 1) mountRow(index);
    mounted = end;
    if (mounted < pages.length) batch = setTimeout(() => mountMore(50), 0);
  };

  const resize = new ResizeObserver(([entry]) => {
    if (!entry) return;
    width = entry.contentRect.width;
    for (const row of rows) layout(row);
    clearTimeout(settle);
    settle = setTimeout(() => {
      settledWidth = width;
      for (const row of rows) paint(row);
    }, 150);
  });
  resize.observe(scroller);

  let density = view().matchMedia(`(resolution: ${ratio}dppx)`);
  const densityChanged = () => {
    density.removeEventListener("change", densityChanged);
    ratio = view().devicePixelRatio || 1;
    density = view().matchMedia(`(resolution: ${ratio}dppx)`);
    density.addEventListener("change", densityChanged);
    for (const row of rows) paint(row);
  };
  density.addEventListener("change", densityChanged);

  scroller.addEventListener("scroll", () => {
    if (jumps.fromJump(scroller.scrollTop)) return;
    const onPageChange = options.onPageChange;
    if (!onPageChange) return;
    if (
      scroller.scrollHeight > scroller.clientHeight &&
      scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 1
    ) {
      onPageChange(Math.min(mounted, pages.length) - 1);
      return;
    }
    const row = rows.find(
      (item) => item.wrapper.offsetTop + item.row.offsetHeight > scroller.scrollTop + 24,
    );
    if (row) onPageChange(row.index);
  });

  const clear = () => {
    clearTimeout(batch);
    for (const row of rows) {
      observer.unobserve(row.row);
      release(row);
    }
    rows = [];
    mounted = 0;
    column.replaceChildren();
  };

  return {
    setPages: (next: ReadonlyArray<PageSize>) => {
      clear();
      pages = next;
      // A later document never takes a scroll for a page it does not have.
      if ((pendingScroll?.index ?? 0) >= pages.length) pendingScroll = undefined;
      width = scroller.clientWidth;
      mountMore(6);
    },
    scrollTo: (index: number, y = 0) => {
      const row = rows.find((item) => item.index === index);
      pendingScroll = row ? undefined : { index, y, top: scroller.scrollTop };
      if (row) scrollToRow(row, y);
    },
    scrollTop: () => scroller.scrollTop,
    close: () => {
      clear();
      clearTimeout(settle);
      observer.disconnect();
      resize.disconnect();
      density.removeEventListener("change", densityChanged);
    },
  };
}

type WordLink =
  | { readonly kind: "external"; readonly url: string }
  | { readonly kind: "internal"; readonly bookmark: string };

type WordSpan = {
  readonly text: string;
  readonly left: number;
  readonly top: number;
  readonly size: number;
  readonly transform: string;
  readonly dir: "ltr" | "rtl";
  readonly link: WordLink | undefined;
  readonly title: string | undefined;
  readonly after: "br" | "tab" | undefined;
};

type WordMethods = {
  readonly open: Method<
    { readonly bytes: ArrayBuffer },
    { readonly pages: ReadonlyArray<PageSize>; readonly loading: boolean }
  >;
  readonly layout: Method<
    undefined,
    { readonly done: false } | { readonly done: true; readonly pages: ReadonlyArray<PageSize> }
  >;
  readonly paint: Method<
    { readonly index: number; readonly scale: number; readonly ratio: number },
    { readonly bitmap: ImageBitmap; readonly vectors: ReadonlyArray<VectorRequest> } | undefined
  >;
  readonly vectors: Method<ReadonlyArray<VectorBitmap>, undefined>;
  readonly build: Method<{ readonly index: number }, undefined>;
  readonly text: Method<{ readonly index: number }, ReadonlyArray<WordSpan>>;
  readonly bookmark: Method<
    { readonly name: string },
    { readonly index: number; readonly y: number } | undefined
  >;
};

const draw = (canvas: HTMLCanvasElement, bitmap: ImageBitmap) => {
  const context = canvas.getContext("bitmaprenderer");
  if (!context) return false;
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  context.transferFromImageBitmap(bitmap);
  return true;
};

const rasterizeAll = async (vectors: ReadonlyArray<VectorRequest>, signal: AbortSignal) => {
  const bitmaps = await Promise.all(vectors.map(rasterize));
  if (signal.aborted) {
    for (const value of bitmaps) value.bitmap?.close();
    return null;
  }
  return bitmaps;
};

const transfers = (bitmaps: ReadonlyArray<VectorBitmap>) =>
  bitmaps.flatMap((value) => (value.bitmap ? [value.bitmap] : []));

type BookmarkTarget = { readonly index: number; readonly y: number };

/**
 * apps/web's WordDocument bookmark following: the latest followed bookmark wins, and one followed
 * before layout reaches its page is retried once layout finishes, unless the reader moves from
 * where they followed it (`top`), even if they later return there.
 */
export function followBookmarks(options: {
  readonly find: (name: string) => Promise<BookmarkTarget | undefined>;
  readonly scrollTo: (index: number, y: number) => void;
  readonly scrollTop: () => number;
}) {
  let request = 0;
  let laidOut = false;
  let pending: string | undefined;
  let top: number | undefined;
  const jump = (current: number, target: BookmarkTarget | undefined) => {
    if (target && current === request && top === options.scrollTop())
      options.scrollTo(target.index, target.y);
  };
  return {
    /** A new document is laying out; earlier follows are dropped. */
    opened: (done: boolean) => {
      request += 1;
      laidOut = done;
      pending = undefined;
    },
    laidOut: async () => {
      laidOut = true;
      const name = pending;
      const current = request;
      pending = undefined;
      if (name === undefined) return;
      jump(current, await options.find(name));
    },
    /** The pages scrolled, by the reader or by a jump. */
    scrolled: () => {
      if (options.scrollTop() === top) return;
      request += 1;
      pending = undefined;
    },
    follow: async (name: string) => {
      const current = ++request;
      pending = undefined;
      top = options.scrollTop();
      const wasLaidOut = laidOut;
      const found = await options.find(name);
      if (current !== request) return;
      if (!found && !laidOut) {
        pending = name;
        return;
      }
      // Layout finished while this lookup waited, so the destination may be laid out now.
      jump(current, found ?? (wasLaidOut ? undefined : await options.find(name)));
    },
  };
}

const pageCount = (m: M, count: number) =>
  m(msg`${plural({ count }, { one: part`${{ count }} page`, other: part`${{ count }} pages` })}`);

/** apps/web's WordDocument: pages painted by its document worker, with a selectable text layer. */
export function mountWord(
  node: HTMLElement,
  bytes: ArrayBuffer,
  m: M,
  callbacks: RendererCallbacks,
): Renderer {
  const controller = new AbortController();
  const fail = (cause: unknown) => {
    if (!controller.signal.aborted) callbacks.error(cause);
  };
  const worker = new Worker(
    new URL("../../../../../web/src/components/files/office/document.worker.ts", import.meta.url),
    { type: "module" },
  );
  const engine = createWorkerClient<WordMethods>(worker, fail);
  const surface = make("div", "flex min-h-0 flex-1 flex-col outline-none");
  scopeSelectAll(surface);
  node.append(surface);

  const paint = async (
    index: number,
    canvas: HTMLCanvasElement,
    scale: number,
    signal: AbortSignal,
    again = false,
  ): Promise<void> => {
    const painted = await engine.call(
      "paint",
      { index, scale, ratio: (canvas.ownerDocument.defaultView ?? window).devicePixelRatio || 1 },
      { key: `paint:${index}`, signal },
    );
    void engine.call("build", { index: index + 1 }, { key: "build", signal }).catch(() => {});
    if (!painted) return;
    if (signal.aborted || !draw(canvas, painted.bitmap)) {
      painted.bitmap.close();
      return;
    }
    if (again || painted.vectors.length === 0) return;
    const bitmaps = await rasterizeAll(painted.vectors, signal);
    if (bitmaps === null) return;
    await engine.call("vectors", bitmaps, { transfer: transfers(bitmaps), signal });
    if (!signal.aborted) await paint(index, canvas, scale, signal, true);
  };

  const bookmarks = followBookmarks({
    find: (name) => engine.call("bookmark", { name }),
    scrollTo: (index, y) => pages.scrollTo(index, y),
    scrollTop: () => pages.scrollTop(),
  });
  const follow = (link: WordLink) => {
    if (link.kind === "external") {
      window.open(link.url, "_blank", "noopener,noreferrer");
      return;
    }
    bookmarks.follow(link.bookmark).catch(fail);
  };

  const textLayer = (index: number, row: HTMLElement) => {
    const layer = make(
      "div",
      "absolute inset-0 select-text overflow-hidden whitespace-pre text-transparent selection:bg-primary/30 selection:text-transparent",
    );
    layer.style.containerType = "inline-size";
    layer.style.fontFamily = "sans-serif";
    layer.style.fontSize = "0";
    layer.style.lineHeight = "1.2";
    row.append(layer);
    const request = new AbortController();
    void engine
      .call("text", { index }, { signal: request.signal })
      .then((spans) => {
        for (const span of spans) {
          const text = make("span", "absolute origin-top-left");
          text.dir = span.dir;
          text.textContent = span.text;
          text.style.left = `${span.left * 100}%`;
          text.style.top = `${span.top * 100}%`;
          text.style.fontSize = `${span.size * 100}cqw`;
          text.style.transform = span.transform;
          text.style.cursor = span.link ? "pointer" : "text";
          if (span.title) {
            text.title = span.title;
            text.setAttribute("aria-label", span.title);
          }
          const link = span.link;
          if (link) {
            text.setAttribute("role", "link");
            text.tabIndex = 0;
            text.addEventListener("click", (event) => {
              const selection = text.ownerDocument.getSelection();
              if (event.button === 0 && (selection?.isCollapsed ?? true)) follow(link);
            });
            text.addEventListener("keydown", (event) => {
              if (event.key !== "Enter") return;
              event.preventDefault();
              follow(link);
            });
          }
          layer.append(text);
          if (span.after === "br") layer.append(make("br"));
          else if (span.after === "tab") layer.append("\t");
        }
      })
      .catch(() => {});
    return () => {
      request.abort();
      layer.remove();
    };
  };

  const pages = mountPages(surface, {
    label: (index) => m(msg`Page ${{ number: String(index + 1) }}`),
    paint: (index, canvas, scale, signal) => paint(index, canvas, scale, signal),
    overlay: textLayer,
    onError: fail,
  });
  // Scroll events reach this capture listener from the pages scroller, including native scrollbar drags.
  surface.addEventListener("scroll", bookmarks.scrolled, { capture: true });

  const buffer = bytes.slice(0);
  void engine
    .call("open", { bytes: buffer }, { transfer: [buffer], signal: controller.signal })
    .then(async (first) => {
      if (controller.signal.aborted) return;
      pages.setPages(first.pages);
      callbacks.opened(
        first.loading
          ? m(msg`${{ count: String(first.pages.length) }}+ pages`)
          : pageCount(m, first.pages.length),
      );
      bookmarks.opened(!first.loading);
      if (!first.loading) return;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      while (!controller.signal.aborted) {
        const step = await engine.call("layout", undefined, { signal: controller.signal });
        if (!step.done) continue;
        if (step.pages.length > 1000) throw new Error(m(msg("Preview limited to 1,000 pages.")));
        pages.setPages(step.pages);
        callbacks.details(pageCount(m, step.pages.length));
        await bookmarks.laidOut();
        break;
      }
    })
    .catch(fail);

  return {
    scrollTo: (index) => pages.scrollTo(index),
    close: () => {
      controller.abort();
      pages.close();
      engine.close();
      surface.remove();
    },
  };
}

type SlideSummary = {
  readonly width: number;
  readonly height: number;
  readonly hidden: boolean;
  readonly notes: string | undefined;
};

type SlideMethods = {
  readonly open: Method<{ readonly bytes: ArrayBuffer }, ReadonlyArray<SlideSummary>>;
  readonly paint: Method<
    { readonly index: number; readonly density: number },
    | {
        readonly kind: "painted";
        readonly bitmap: ImageBitmap;
        readonly vectors: ReadonlyArray<VectorRequest>;
      }
    | { readonly kind: "failed" }
    | { readonly kind: "cancelled" }
  >;
  readonly vectors: Method<ReadonlyArray<VectorBitmap>, void>;
};

/** apps/web's Presentation: slides painted by its presentation worker, with speaker notes. */
export function mountSlides(
  node: HTMLElement,
  bytes: ArrayBuffer,
  m: M,
  callbacks: RendererCallbacks,
): Renderer {
  const controller = new AbortController();
  const fail = (cause: unknown) => {
    if (!controller.signal.aborted) callbacks.error(cause);
  };
  const worker = new Worker(
    new URL(
      "../../../../../web/src/components/files/office/presentation.worker.ts",
      import.meta.url,
    ),
    { type: "module" },
  );
  const engine = createWorkerClient<SlideMethods>(worker, fail);
  const surface = make("div", "flex min-h-0 flex-1 flex-col outline-none");
  scopeSelectAll(surface);
  node.append(surface);
  let slides: ReadonlyArray<SlideSummary> = [];
  let current = 0;

  const showFailed = (row: HTMLElement, failed: boolean) => {
    row.querySelector("[data-slide-failed]")?.remove();
    if (!failed) return;
    const note = make(
      "p",
      "absolute inset-0 flex items-center justify-center bg-background/80 p-4 text-xs text-foreground",
    );
    note.dataset.slideFailed = "";
    note.setAttribute("role", "status");
    note.textContent = m(msg("This slide could not be drawn."));
    row.append(note);
  };

  const paint = async (
    index: number,
    canvas: HTMLCanvasElement,
    scale: number,
    signal: AbortSignal,
    row: HTMLElement,
    again = false,
  ): Promise<void> => {
    const result = await engine.call(
      "paint",
      { index, density: ((row.ownerDocument.defaultView ?? window).devicePixelRatio || 1) * scale },
      { key: `slide:${index}`, signal },
    );
    if (signal.aborted || result.kind === "cancelled") {
      if (result.kind === "painted") result.bitmap.close();
      return;
    }
    showFailed(row, result.kind === "failed");
    if (result.kind === "failed") return;
    if (!draw(canvas, result.bitmap)) {
      result.bitmap.close();
      throw new Error(m(msg("This browser cannot draw slides.")));
    }
    if (again || result.vectors.length === 0) return;
    const bitmaps = await rasterizeAll(result.vectors, signal);
    if (bitmaps === null) return;
    await engine.call("vectors", bitmaps, { transfer: transfers(bitmaps), signal });
    if (!signal.aborted) await paint(index, canvas, scale, signal, row, true);
  };

  const pages = mountPages(surface, {
    label: (index) => m(msg`Slide ${{ number: String(index + 1) }}`),
    paint,
    overlay: (index, row) => {
      if (!slides[index]?.hidden) return () => {};
      const veil = make("div", "pointer-events-none absolute inset-0 bg-white/50");
      row.append(veil);
      return () => veil.remove();
    },
    footer: (index) => {
      const slide = slides[index];
      if (!slide || (!slide.notes && !slide.hidden)) return null;
      const footer = make("div", "space-y-1 text-xs text-muted-foreground");
      if (slide.hidden) {
        const hidden = make("p");
        hidden.textContent = m(msg("Hidden slide"));
        footer.append(hidden);
      }
      if (slide.notes) {
        const notes = make("p", "select-text whitespace-pre-wrap break-words");
        notes.setAttribute("role", "note");
        notes.setAttribute("aria-label", m(msg("Speaker notes")));
        notes.textContent = slide.notes;
        footer.append(notes);
      }
      return footer;
    },
    onPageChange: (index) => {
      if (index === current) return;
      current = index;
      callbacks.page(index, slides.length);
    },
    onError: fail,
  });

  const buffer = bytes.slice(0);
  void engine
    .call("open", { bytes: buffer }, { transfer: [buffer], signal: controller.signal })
    .then((opened) => {
      if (controller.signal.aborted) return;
      if (opened.length === 0 || opened.length > 500) {
        throw new Error(m(msg("Preview limited to presentations with 1 to 500 slides.")));
      }
      slides = opened;
      pages.setPages(opened);
      callbacks.page(0, opened.length);
      callbacks.opened(
        m(
          msg`${plural({ count: opened.length }, { one: part`${{ count: opened.length }} slide`, other: part`${{ count: opened.length }} slides` })}`,
        ),
      );
    })
    .catch(fail);

  return {
    scrollTo: (index) => {
      current = index;
      pages.scrollTo(index);
    },
    close: () => {
      controller.abort();
      pages.close();
      engine.close();
      surface.remove();
    },
  };
}
