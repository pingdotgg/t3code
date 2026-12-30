import { PasswordResponses, TextLayer, type PDFDocumentProxy } from "pdfjs-dist";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Mount from "effect/ui/Mount";

import { openPdf } from "./pdfDocument.ts";
import {
  currentPdfPage,
  pdfFindIncludes,
  pdfFindMatchRuns,
  pdfPageOffsets,
  pdfPageScrollTop,
  pdfPageText,
  pdfPageWidth,
  pdfResizedScrollTop,
  pdfRestoredScrollTop,
  PDF_MAX_ZOOM,
  PDF_MIN_ZOOM,
  visiblePdfPages,
} from "./pdfLayout.ts";
import { PreviewFailure } from "./previewShared.ts";
import { readPreviewBytes } from "./previewWorker.ts";
import "./pdfViewer.css";

// apps/web's PdfViewer pages: pdf.js owns the canvases, text layers and link boxes, so they are
// drawn here, under the scroll region the preview gives this mount.

const MAX_PAGES = 2000;
const MAX_FIND_TEXT = 4 * 1024 * 1024;
const MAX_POSITIONS = 50;

interface PdfPosition {
  readonly page: number;
  readonly offset: number;
  readonly zoom: number | null;
  readonly left: number;
  readonly width: number;
  readonly ratios: ReadonlyArray<number>;
}
// Thread switches unmount the preview; retain only the most recent documents.
const positions = new Map<string, PdfPosition>();

/** The words the pages draw or report, already in the reader's language. */
export const PdfPagesText = Schema.Struct({
  /** "Page N" with the number as U+0000. */
  page: Schema.String,
  renderFailed: Schema.String,
  tooLong: Schema.String,
  tooManyPages: Schema.String,
  unableToOpen: Schema.String,
  tooMuchText: Schema.String,
  couldNotSearch: Schema.String,
});

export type PdfPagesEvent =
  | { readonly _tag: "Loaded"; readonly pages: number; readonly zoom: number | null }
  | { readonly _tag: "NeedsPassword"; readonly incorrect: boolean }
  | { readonly _tag: "Failed"; readonly message: string; readonly failure: PreviewFailure | null }
  | { readonly _tag: "Viewed"; readonly page: number; readonly scale: number }
  | { readonly _tag: "Zoomed"; readonly zoom: number }
  | { readonly _tag: "Searching" }
  | { readonly _tag: "Found"; readonly query: string; readonly matches: ReadonlyArray<number> }
  | { readonly _tag: "FindFailed"; readonly query: string; readonly message: string };

type PdfLink = { readonly box: readonly [number, number, number, number] } & (
  | { readonly url: string }
  | { readonly page: number }
);

/** Resolves a link annotation's destination, named or explicit, to a page index. */
async function pdfLinkPage(pdf: PDFDocumentProxy, dest: unknown): Promise<number | null> {
  const explicit: unknown = typeof dest === "string" ? await pdf.getDestination(dest) : dest;
  if (!Array.isArray(explicit)) return null;
  const ref: unknown = explicit[0];
  if (typeof ref === "number" && Number.isInteger(ref)) return ref;
  if (typeof ref !== "object" || ref === null || !("num" in ref) || !("gen" in ref)) return null;
  const { num, gen } = ref;
  return typeof num === "number" && typeof gen === "number" ? pdf.getPageIndex({ num, gen }) : null;
}

const errorMessage = (cause: unknown) =>
  cause instanceof Error && cause.message.length > 0 ? cause.message : null;

/**
 * apps/web's PdfViewer document and pages: reads the file, opens it, draws the pages near the
 * view, marks Find matches in their text, and keeps the place across zooms and resizes.
 */
export const MountPdfPages = Mount.makeStream(
  "PdfPages",
  {
    args: {
      url: Schema.String,
      allowLargeFile: Schema.Boolean,
      positionKey: Schema.NullOr(Schema.String),
      zoom: Schema.NullOr(Schema.Number),
      /** Find stays open with a blank query: its page text stays read for the next one. */
      findOpen: Schema.Boolean,
      query: Schema.String,
      jump: Schema.NullOr(Schema.Struct({ seq: Schema.Number, page: Schema.Number })),
      password: Schema.NullOr(Schema.Struct({ seq: Schema.Number, value: Schema.String })),
      text: PdfPagesText,
    },
  },
  (node: HTMLDivElement, initial, changes): Stream.Stream<PdfPagesEvent> =>
    Stream.callback<PdfPagesEvent>((queue) =>
      Effect.gen(function* () {
        const emit = (event: PdfPagesEvent) => Queue.offerUnsafe(queue, event);
        let args = initial;
        const saved = args.positionKey === null ? undefined : positions.get(args.positionKey);
        let pdf: PDFDocumentProxy | null = null;
        let disposed = false;
        let ratios: ReadonlyArray<number> = [];
        let pageWidth = 612;
        let zoom = saved?.zoom ?? args.zoom;
        let width = 0;
        let viewport = { width: node.clientWidth || 600, height: node.clientHeight || 800 };
        let lastViewed = { page: -1, scale: -1 };
        let submitPassword: ((password: string) => void) | null = null;
        let findPages: { pdf: PDFDocumentProxy; pages: Array<string> } | null = null;
        let findTimer: ReturnType<typeof setTimeout> | undefined;
        let findRun = 0;
        let timeout: ReturnType<typeof setTimeout> | undefined;
        const mounted = new Map<number, { element: HTMLDivElement; dispose: () => void }>();
        const inner = document.createElement("div");
        inner.className = "relative";
        node.replaceChildren(inner);

        const fail = (message: string, failure: PreviewFailure | null = null) => {
          if (disposed) return;
          clearTimeout(timeout);
          emit({ _tag: "Failed", message, failure });
        };
        const startTimeout = () => {
          clearTimeout(timeout);
          timeout = setTimeout(() => {
            fail(args.text.tooLong);
            disposed = true;
            void task?.destroy();
          }, 30_000);
        };

        const offsetsOf = () => pdfPageOffsets(ratios, width);
        const pageLeft = (pageWidthPx: number) => Math.max(16, (viewport.width - pageWidthPx) / 2);
        const savePosition = () => {
          if (pdf === null || args.positionKey === null) return;
          const offsets = offsetsOf();
          const page = currentPdfPage(offsets, ratios.length, node.scrollTop);
          positions.delete(args.positionKey);
          positions.set(args.positionKey, {
            page,
            offset: Math.max(0, node.scrollTop - ((offsets[page] ?? 16) - 16)),
            zoom,
            left: node.scrollLeft,
            width,
            ratios,
          });
          const oldest = positions.keys().next();
          if (positions.size > MAX_POSITIONS && !oldest.done) positions.delete(oldest.value);
        };
        const report = () => {
          if (pdf === null) return;
          const page = currentPdfPage(offsetsOf(), ratios.length, node.scrollTop);
          const scale = pdfPageWidth(viewport.width, pageWidth, zoom).scale;
          if (page === lastViewed.page && scale === lastViewed.scale) return;
          lastViewed = { page, scale };
          emit({ _tag: "Viewed", page, scale });
        };

        const highlight = (layer: HTMLElement) => {
          // Nothing is marked while Find is empty, so pages skip the scan.
          if (!args.query.trim()) {
            for (const hit of layer.querySelectorAll(".pdf-find-match"))
              hit.classList.remove("pdf-find-match");
            return;
          }
          const elements = Array.from(layer.querySelectorAll('span[role="presentation"], br'));
          const hits = pdfFindMatchRuns(
            elements.map((element) =>
              element.tagName === "BR" ? "\n" : (element.textContent ?? ""),
            ),
            args.query,
          );
          elements.forEach((element, index) =>
            element.classList.toggle("pdf-find-match", hits[index] === true),
          );
        };

        const drawPage = (document_: PDFDocumentProxy, index: number, element: HTMLDivElement) => {
          let cancelled = false;
          let paint:
            | ReturnType<Awaited<ReturnType<PDFDocumentProxy["getPage"]>>["render"]>
            | undefined;
          let layer: TextLayer | undefined;
          let loaded: Awaited<ReturnType<PDFDocumentProxy["getPage"]>> | undefined;
          let settle: ReturnType<typeof setTimeout> | undefined;
          let observer: MutationObserver | undefined;
          const canvas = document.createElement("canvas");
          canvas.className = "block h-full w-full";
          canvas.setAttribute("aria-label", args.text.page.replace("\u0000", String(index + 1)));
          const text = document.createElement("div");
          text.setAttribute("data-pdf-text-layer", "");
          const links = document.createElement("div");
          links.className = "pointer-events-none absolute inset-0";
          element.replaceChildren(canvas, text, links);
          let drawnWidth = 0;
          const draw = (drawWidth: number, delay: boolean) => {
            void (async () => {
              // A drag changes the width every frame. CSS scales the painted page until it settles.
              if (delay) await new Promise((resolve) => (settle = setTimeout(resolve, 150)));
              if (cancelled) return;
              const page = await document_.getPage(index + 1);
              loaded = page;
              if (cancelled) return;
              const natural = page.getViewport({ scale: 1 });
              const ratio = natural.height / natural.width;
              if (ratios[index] !== ratio) {
                ratios = ratios.map((value, i) => (i === index ? ratio : value));
                layout();
              }
              const view = page.getViewport({ scale: drawWidth / natural.width });
              const pixels = Math.min(
                2,
                // A thread pop-out's own screen, which may not be the main window's.
                (element.ownerDocument.defaultView ?? window).devicePixelRatio || 1,
                Math.sqrt((8 * 1024 * 1024) / (view.width * view.height)),
              );
              // Resizing a canvas blanks it, so the page paints off screen and replaces it whole.
              const buffer = document.createElement("canvas");
              buffer.width = Math.ceil(view.width * pixels);
              buffer.height = Math.ceil(view.height * pixels);
              paint?.cancel();
              layer?.cancel();
              paint = page.render({
                canvas: buffer,
                viewport: view,
                transform: [pixels, 0, 0, pixels, 0, 0],
                background: "white",
              });
              text.replaceChildren();
              text.style.setProperty("--total-scale-factor", String(view.scale));
              layer = new TextLayer({
                container: text,
                viewport: view,
                textContentSource: page.streamTextContent(),
              });
              const shown = paint.promise.then(() => {
                if (cancelled) return;
                canvas.width = buffer.width;
                canvas.height = buffer.height;
                canvas.getContext("2d", { alpha: false })?.drawImage(buffer, 0, 0);
                buffer.width = 0;
              });
              const linked = page
                .getAnnotations({ intent: "display" })
                .then(async (annotations) => {
                  const found: Array<PdfLink> = [];
                  for (const annotation of annotations) {
                    if (annotation.subtype !== "Link") continue;
                    const [x1, y1] = view.convertToViewportPoint(
                      annotation.rect[0],
                      annotation.rect[1],
                    );
                    const [x2, y2] = view.convertToViewportPoint(
                      annotation.rect[2],
                      annotation.rect[3],
                    );
                    const box = [
                      Math.min(x1, x2) / view.width,
                      Math.min(y1, y2) / view.height,
                      Math.abs(x2 - x1) / view.width,
                      Math.abs(y2 - y1) / view.height,
                    ] as const;
                    if (
                      typeof annotation.url === "string" &&
                      /^https?:\/\//i.test(annotation.url)
                    ) {
                      found.push({ box, url: annotation.url });
                      continue;
                    }
                    const target = await pdfLinkPage(document_, annotation.dest).catch(() => null);
                    if (target !== null && target >= 0 && target < document_.numPages)
                      found.push({ box, page: target });
                  }
                  if (!cancelled) drawLinks(found);
                })
                // A page whose annotations cannot be read still renders, without links.
                .catch(() => undefined);
              await Promise.all([shown, layer.render(), linked]);
            })().catch((cause: unknown) => {
              if (!cancelled) fail(errorMessage(cause) ?? args.text.renderFailed);
            });
          };
          const drawLinks = (found: ReadonlyArray<PdfLink>) => {
            links.replaceChildren(
              ...found.map((link) => {
                const anchor = document.createElement("a");
                const [left, top, boxWidth, boxHeight] = link.box;
                anchor.className = "pointer-events-auto absolute";
                anchor.style.left = `${left * 100}%`;
                anchor.style.top = `${top * 100}%`;
                anchor.style.width = `${boxWidth * 100}%`;
                anchor.style.height = `${boxHeight * 100}%`;
                if ("url" in link) {
                  anchor.href = link.url;
                  anchor.target = "_blank";
                  anchor.rel = "noopener noreferrer";
                  anchor.setAttribute("aria-label", link.url);
                } else {
                  const target = link.page;
                  anchor.href = `#page=${target + 1}`;
                  anchor.setAttribute(
                    "aria-label",
                    args.text.page.replace("\u0000", String(target + 1)),
                  );
                  anchor.addEventListener("click", (event) => {
                    event.preventDefault();
                    showPage(target);
                  });
                  // Middle-clicking an <a> skips click and would open #page=N in a new app tab.
                  anchor.addEventListener("auxclick", (event) => {
                    if (event.button === 1) event.preventDefault();
                  });
                }
                return anchor;
              }),
            );
          };
          const mark = () => highlight(text);
          const query = () => {
            observer?.disconnect();
            observer = undefined;
            mark();
            if (!args.query.trim()) return;
            observer = new MutationObserver(mark);
            observer.observe(text, { childList: true, subtree: true });
          };
          return {
            resize: (next: number) => {
              if (next === drawnWidth) return;
              const delay = drawnWidth !== 0;
              drawnWidth = next;
              clearTimeout(settle);
              draw(next, delay);
            },
            query,
            dispose: () => {
              cancelled = true;
              clearTimeout(settle);
              observer?.disconnect();
              paint?.cancel();
              layer?.cancel();
              // Release operator lists when virtual pages leave the viewport.
              void Promise.allSettled([paint?.promise]).then(() => loaded?.cleanup());
            },
          };
        };
        const pageDrawers = new Map<number, ReturnType<typeof drawPage>>();

        function layout() {
          if (pdf === null) return;
          const document_ = pdf;
          width = pdfPageWidth(viewport.width, pageWidth, zoom).width;
          const offsets = offsetsOf();
          inner.style.height = `max(${offsets.at(-1) ?? 0}px, calc(100% + ${(offsets.at(-2) ?? 16) - 16}px))`;
          inner.style.minWidth = `${width + 32}px`;
          const visible = visiblePdfPages(ratios, offsets, node.scrollTop, viewport.height);
          const keep = new Set(visible.map(({ index }) => index));
          for (const [index, entry] of mounted) {
            if (keep.has(index)) continue;
            entry.dispose();
            entry.element.remove();
            mounted.delete(index);
            pageDrawers.delete(index);
          }
          for (const { index, ratio } of visible) {
            let entry = mounted.get(index);
            if (entry === undefined) {
              const element = document.createElement("div");
              element.className = "absolute bg-white shadow-sm";
              element.style.setProperty("--total-scale-factor", "1");
              const drawer = drawPage(document_, index, element);
              pageDrawers.set(index, drawer);
              entry = { element, dispose: drawer.dispose };
              mounted.set(index, entry);
              inner.appendChild(element);
              drawer.query();
            }
            entry.element.style.top = `${offsets[index] ?? 0}px`;
            entry.element.style.left = `${pageLeft(width)}px`;
            entry.element.style.width = `${width}px`;
            entry.element.style.height = `${width * ratio}px`;
            pageDrawers.get(index)?.resize(width);
          }
        }

        function showPage(index: number) {
          node.scrollTo({ top: pdfPageScrollTop(offsetsOf(), index) });
        }

        /** A new page width keeps the place in view, or the page point under the pointer. */
        const applyZoom = (next: number | null, client?: { x: number; y: number }) => {
          if (pdf === null || next === zoom) return;
          const offsets = offsetsOf();
          const rect = node.getBoundingClientRect();
          const top = node.scrollTop + (client ? client.y - rect.top : 0);
          const page = currentPdfPage(offsets, ratios.length, top);
          const fromWidth = width;
          const pageTop = offsets[page] ?? 16;
          const point = client && {
            x: node.scrollLeft + client.x - rect.left - pageLeft(fromWidth),
            y: top - pageTop,
          };
          const offset = top - (pageTop - 16);
          zoom = next;
          layout();
          const ratio = width / fromWidth;
          const after = offsetsOf()[page] ?? 16;
          node.scrollTo(
            client && point
              ? {
                  top: after + point.y * ratio - (client.y - rect.top),
                  left: pageLeft(width) + point.x * ratio - (client.x - rect.left),
                }
              : { top: after - 16 + offset * ratio },
          );
          layout();
          savePosition();
          report();
        };

        const onScroll = () => {
          layout();
          savePosition();
          report();
        };
        node.addEventListener("scroll", onScroll, { passive: true });
        // React has no gesture events and wheel listeners must be active to stop a pinch zooming
        // the page, so both listen here.
        const onWheel = (event: WheelEvent) => {
          if (!event.ctrlKey || pdf === null) return;
          event.preventDefault();
          const delta = Math.max(-25, Math.min(25, event.deltaY));
          pinch(Math.exp(-delta / 100), event.clientX, event.clientY);
        };
        let gestureScale = 1;
        const onGesture = (event: Event) => {
          if (pdf === null) return;
          event.preventDefault();
          const next: unknown = Reflect.get(event, "scale");
          if (typeof next !== "number" || !Number.isFinite(next) || next <= 0) return;
          if (event.type === "gesturestart") {
            gestureScale = next;
            return;
          }
          const factor = next / gestureScale;
          gestureScale = next;
          const x: unknown = Reflect.get(event, "clientX");
          const y: unknown = Reflect.get(event, "clientY");
          pinch(factor, typeof x === "number" ? x : 0, typeof y === "number" ? y : 0);
        };
        const pinch = (factor: number, x: number, y: number) => {
          const from = pdfPageWidth(viewport.width, pageWidth, zoom).scale;
          // Fit width can sit outside the manual range; pinching farther out would clamp and leave Fit.
          if (factor === 1 || (factor < 1 ? from <= PDF_MIN_ZOOM : from >= PDF_MAX_ZOOM)) return;
          const next = Math.min(PDF_MAX_ZOOM, Math.max(PDF_MIN_ZOOM, from * factor));
          if (next === from) return;
          applyZoom(next, { x, y });
          emit({ _tag: "Zoomed", zoom: next });
        };
        node.addEventListener("wheel", onWheel, { passive: false });
        node.addEventListener("gesturestart", onGesture, { passive: false });
        node.addEventListener("gesturechange", onGesture, { passive: false });
        const resizeObserver = new ResizeObserver(() => {
          const next = { width: node.clientWidth, height: node.clientHeight };
          if (next.width === viewport.width && next.height === viewport.height) return;
          const from = { top: node.scrollTop, width };
          viewport = next;
          if (pdf === null) return;
          const nextWidth = pdfPageWidth(viewport.width, pageWidth, zoom).width;
          if (nextWidth !== from.width) {
            const top = pdfResizedScrollTop(ratios, from, nextWidth);
            layout();
            node.scrollTo({ top });
          }
          layout();
          report();
        });
        resizeObserver.observe(node);

        const find = (query: string) => {
          clearTimeout(findTimer);
          const run = ++findRun;
          if (pdf === null) return;
          if (!query.trim()) {
            if (!args.findOpen) findPages = null;
            emit({ _tag: "Found", query, matches: [] });
            return;
          }
          const document_ = pdf;
          findTimer = setTimeout(() => {
            emit({ _tag: "Searching" });
            void (async () => {
              // Refining a search reads each page's text once.
              if (findPages?.pdf !== document_) findPages = { pdf: document_, pages: [] };
              const { pages } = findPages;
              const found: Array<number> = [];
              const sizes: Array<number> = [];
              let size = 0;
              for (let index = 0; index < document_.numPages; index++) {
                const page = await document_.getPage(index + 1);
                const pageSize = page.getViewport({ scale: 1 });
                sizes.push(pageSize.height / pageSize.width);
                if (run !== findRun) return;
                const text = pages[index] ?? pdfPageText((await page.getTextContent()).items);
                if (run !== findRun) return;
                size += text.length;
                if (size > MAX_FIND_TEXT) throw new Error(args.text.tooMuchText);
                pages[index] = text;
                if (!pdfFindIncludes(text, query)) continue;
                found.push(index);
                if (found.length > 1) continue;
                // Pages up to the first hit are measured, so its jump lands before the scan ends.
                ratios = [...sizes, ...ratios.slice(sizes.length)];
                layout();
                showPage(index);
              }
              if (run !== findRun) return;
              ratios = sizes;
              layout();
              emit({ _tag: "Found", query, matches: found });
            })().catch((cause: unknown) => {
              if (run === findRun)
                emit({
                  _tag: "FindFailed",
                  query,
                  message: errorMessage(cause) ?? args.text.couldNotSearch,
                });
            });
          }, 250);
        };

        let task: ReturnType<typeof openPdf> | undefined;
        if (!args.allowLargeFile) startTimeout();
        yield* readPreviewBytes(args.url, args.allowLargeFile ? Infinity : 50 * 1024 * 1024).pipe(
          Effect.provide(FetchHttpClient.layer),
          Effect.matchEffect({
            onFailure: (failure) =>
              Effect.sync(() =>
                fail(failure.message, {
                  message: failure.message,
                  ...(failure.code === undefined ? {} : { code: failure.code }),
                  ...(failure.sizeBytes === undefined ? {} : { sizeBytes: failure.sizeBytes }),
                }),
              ),
            onSuccess: (bytes) =>
              Effect.sync(() => {
                if (disposed) return;
                startTimeout();
                const opening = openPdf(bytes);
                task = opening;
                opening.onPassword = (update: (password: string) => void, reason: number) => {
                  if (disposed) return;
                  clearTimeout(timeout);
                  submitPassword = (password) => {
                    submitPassword = null;
                    startTimeout();
                    update(password);
                  };
                  emit({
                    _tag: "NeedsPassword",
                    incorrect: reason === PasswordResponses.INCORRECT_PASSWORD,
                  });
                };
                void (async () => {
                  const document_ = await opening.promise;
                  if (document_.numPages > MAX_PAGES) throw new Error(args.text.tooManyPages);
                  const initialPage = saved?.page ?? 0;
                  const first = (await document_.getPage(1)).getViewport({ scale: 1 });
                  const sizes = await Promise.all(
                    Array.from(
                      { length: Math.min(initialPage + 1, document_.numPages) },
                      async (_, index) => {
                        const size = (await document_.getPage(index + 1)).getViewport({
                          scale: 1,
                        });
                        return size.height / size.width;
                      },
                    ),
                  );
                  if (disposed) return;
                  clearTimeout(timeout);
                  pageWidth = first.width;
                  ratios =
                    saved?.ratios.length === document_.numPages
                      ? saved.ratios
                      : Array.from(
                          { length: document_.numPages },
                          (_, index) => sizes[index] ?? first.height / first.width,
                        );
                  pdf = document_;
                  viewport = { width: node.clientWidth || 600, height: node.clientHeight || 800 };
                  layout();
                  node.scrollTo({
                    top: pdfRestoredScrollTop(
                      ratios,
                      width,
                      saved ?? { page: 0, offset: 0 },
                      saved?.width,
                    ),
                    left: saved?.left ?? 0,
                  });
                  layout();
                  emit({ _tag: "Loaded", pages: document_.numPages, zoom });
                  report();
                  if (args.query.trim()) find(args.query);
                })().catch((cause: unknown) => fail(errorMessage(cause) ?? args.text.unableToOpen));
              }),
          }),
          Effect.forkScoped,
        );

        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            disposed = true;
            submitPassword = null;
            clearTimeout(timeout);
            clearTimeout(findTimer);
            findRun++;
            resizeObserver.disconnect();
            node.removeEventListener("scroll", onScroll);
            node.removeEventListener("wheel", onWheel);
            node.removeEventListener("gesturestart", onGesture);
            node.removeEventListener("gesturechange", onGesture);
            for (const entry of mounted.values()) entry.dispose();
            mounted.clear();
            void task?.destroy();
          }),
        );

        yield* Stream.runForEach(changes, (next) =>
          Effect.sync(() => {
            const previous = args;
            args = next;
            if (next.password !== null && next.password.seq !== previous.password?.seq) {
              submitPassword?.(next.password.value);
            }
            if (next.zoom !== previous.zoom && next.zoom !== zoom) applyZoom(next.zoom);
            if (!next.findOpen && previous.findOpen) findPages = null;
            if (next.query !== previous.query) {
              for (const drawer of pageDrawers.values()) drawer.query();
              find(next.query);
            }
            if (next.jump !== null && next.jump.seq !== previous.jump?.seq)
              showPage(next.jump.page);
          }),
        ).pipe(Effect.forkScoped);
      }),
    ),
);
