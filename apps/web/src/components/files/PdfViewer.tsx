import { FilePasswordPrompt } from "./FilePasswordPrompt";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type MouseEvent,
  type ReactNode,
} from "react";
import { PasswordResponses, TextLayer, type PDFDocumentProxy } from "pdfjs-dist";
import { useMessages, msg, useGT, plural, part } from "gt-react";

import { ChevronDownIcon, ChevronUpIcon, MinusIcon, PlusIcon, XIcon } from "lucide-react";
import { Button } from "~/components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "~/components/ui/input-group";
import { findBarStepFromKey } from "~/keybindings";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { cn } from "~/lib/utils";
import { registerCommands } from "~/shortcuts/dispatcher";
import { observeResize } from "~/lib/observeResize";
import {
  FileSurfaceAction,
  FileSurfaceFailure,
  FileSurfaceLoading,
  selectRenderedContentOnSelectAll,
} from "./fileSurfaceChrome";
import { readBoundedDocument } from "./readBoundedDocument";
import { previewErrorText } from "./previewFailureMessages";
import { previewDownloadFailure, type PreviewFailure } from "./previewFailure";
import { openPdf } from "./pdfDocument";
import {
  currentPdfPage,
  foldPdfPageText,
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
  stepPdfZoom,
  visiblePdfPages,
} from "./pdfLayout";
import "./pdfViewer.css";

const MAX_PAGES = 2000;
const MAX_FIND_TEXT = 4 * 1024 * 1024;

const MAX_POSITIONS = 50;
type PdfPosition = PdfViewState & { width: number; ratios: readonly number[] };
// Thread switches unmount the preview; retain only the most recent documents.
const positions = new Map<string, PdfPosition>();

type PdfLink = { box: readonly [number, number, number, number] } & (
  | { url: string }
  | { page: number }
);

// Resolves a link annotation's destination, named or explicit, to a page index.
async function pdfLinkPage(pdf: PDFDocumentProxy, dest: unknown): Promise<number | null> {
  const explicit: unknown = typeof dest === "string" ? await pdf.getDestination(dest) : dest;
  if (!Array.isArray(explicit)) return null;
  const [ref] = explicit as unknown[];
  if (Number.isInteger(ref)) return ref as number;
  if (typeof ref !== "object" || ref === null) return null;
  return pdf.getPageIndex(ref as Parameters<PDFDocumentProxy["getPageIndex"]>[0]);
}

export type PdfViewState = {
  page: number;
  offset: number;
  zoom: number | null;
  left: number;
};

function isNodeOfAnyWindow(target: EventTarget | null): target is Node {
  return target !== null && "nodeType" in target && typeof target.nodeType === "number";
}

function readDevicePixelRatio(view: Window): number {
  const ratio = view.devicePixelRatio;
  return Number.isFinite(ratio) && ratio > 0 ? ratio : 1;
}

function subscribeDevicePixelRatio(view: Window, onChange: () => void): () => void {
  if (typeof view.matchMedia !== "function") return () => {};
  let disposed = false;
  let media: MediaQueryList | null = null;
  const arm = () => {
    media?.removeEventListener("change", handleChange);
    media = null;
    if (disposed || view.closed) return;
    // Resolution queries track only their initial ratio; re-arm after every display change.
    media = view.matchMedia(`(resolution: ${readDevicePixelRatio(view)}dppx)`);
    media.addEventListener("change", handleChange);
  };
  const handleChange = () => {
    if (disposed) return;
    arm();
    onChange();
  };
  arm();
  return () => {
    disposed = true;
    media?.removeEventListener("change", handleChange);
    media = null;
  };
}

function getServerDevicePixelRatio(): number {
  return 1;
}

function useOwnerDevicePixelRatio(view: Window): number {
  return useSyncExternalStore(
    (onStoreChange) => subscribeDevicePixelRatio(view, onStoreChange),
    () => readDevicePixelRatio(view),
    getServerDevicePixelRatio,
  );
}

function PdfPage(props: {
  document: PDFDocumentProxy;
  index: number;
  width: number;
  pixelRatio: number;
  query: string;
  onSize: (index: number, ratio: number) => void;
  onError: (error: string) => void;
  onPageLink: (index: number) => void;
  onOpenLink: ((url: string, event: MouseEvent) => void) | undefined;
}) {
  const m = useMessages();
  const readMessages = useEffectEvent(() => m);
  const gt = useGT();
  const [links, setLinks] = useState<readonly PdfLink[]>([]);
  const canvas = useRef<HTMLCanvasElement>(null);
  const text = useRef<HTMLDivElement>(null);
  const painted = useRef<PDFDocumentProxy>(null);
  const { document: pdf, index, width, pixelRatio, onSize, onError } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Render the PDF page canvas and text layer, cancelling tasks and releasing pdf.js page resources on cleanup.
  useEffect(() => {
    let cancelled = false;
    let paint: ReturnType<Awaited<ReturnType<PDFDocumentProxy["getPage"]>>["render"]> | undefined;
    let layer: TextLayer | undefined;
    let loadedPage: Awaited<ReturnType<PDFDocumentProxy["getPage"]>> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void (async () => {
      // A drag changes the width every frame. CSS scales the painted page until the width settles.
      if (painted.current === pdf)
        await new Promise((resolve) => (timer = setTimeout(resolve, 150)));
      const page = await pdf.getPage(index + 1);
      loadedPage = page;
      if (cancelled || !canvas.current || !text.current) {
        page.cleanup();
        return;
      }
      const natural = page.getViewport({ scale: 1 });
      onSize(index, natural.height / natural.width);
      const viewport = page.getViewport({ scale: width / natural.width });
      const ratio = Math.min(
        2,
        pixelRatio,
        Math.sqrt((8 * 1024 * 1024) / (viewport.width * viewport.height)),
      );
      // Resizing a canvas blanks it, so the page paints off screen and replaces the old one whole.
      const buffer = document.createElement("canvas");
      buffer.width = Math.ceil(viewport.width * ratio);
      buffer.height = Math.ceil(viewport.height * ratio);
      paint = page.render({
        canvas: buffer,
        viewport,
        transform: [ratio, 0, 0, ratio, 0, 0],
        background: "white",
      });
      text.current.replaceChildren();
      text.current.style.setProperty("--total-scale-factor", String(viewport.scale));
      layer = new TextLayer({
        container: text.current,
        viewport,
        textContentSource: page.streamTextContent(),
      });
      const shown = paint.promise.then(() => {
        if (cancelled || !canvas.current) return;
        canvas.current.width = buffer.width;
        canvas.current.height = buffer.height;
        canvas.current.getContext("2d", { alpha: false })?.drawImage(buffer, 0, 0);
        buffer.width = 0;
        painted.current = pdf;
      });
      const linked = page.getAnnotations({ intent: "display" }).then(async (annotations) => {
        const found: PdfLink[] = [];
        for (const annotation of annotations) {
          if (annotation.subtype !== "Link") continue;
          const [x1, y1] = viewport.convertToViewportPoint(annotation.rect[0], annotation.rect[1]);
          const [x2, y2] = viewport.convertToViewportPoint(annotation.rect[2], annotation.rect[3]);
          const box = [
            Math.min(x1, x2) / viewport.width,
            Math.min(y1, y2) / viewport.height,
            Math.abs(x2 - x1) / viewport.width,
            Math.abs(y2 - y1) / viewport.height,
          ] as const;
          if (typeof annotation.url === "string" && /^https?:\/\//i.test(annotation.url)) {
            found.push({ box, url: annotation.url });
            continue;
          }
          const target = await pdfLinkPage(pdf, annotation.dest).catch(() => null);
          if (target !== null && target >= 0 && target < pdf.numPages)
            found.push({ box, page: target });
        }
        if (!cancelled) setLinks(found);
      });
      // A page whose annotations cannot be read still renders, without links.
      const linkedOrNone = linked.catch(() => undefined);
      await Promise.all([shown, layer.render(), linkedOrNone]);
    })().catch((cause: unknown) => {
      if (!cancelled)
        onError(
          thrownErrorMessage(cause, readMessages()) ??
            readMessages()(msg("This PDF page could not render.")),
        );
    });
    return () => {
      cancelled = true;
      clearTimeout(timer);
      paint?.cancel();
      layer?.cancel();
      // Release operator lists when virtual pages leave the viewport.
      void Promise.allSettled([paint?.promise]).then(() => loadedPage?.cleanup());
    };
  }, [pdf, index, width, pixelRatio, onSize, onError]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Highlight pdf.js-owned text nodes and observe asynchronous text layer mutations for the current search query.
  useEffect(() => {
    const node = text.current;
    if (!node) return;
    if (!props.query.trim()) {
      for (const hit of node.querySelectorAll(".pdf-find-match"))
        hit.classList.remove("pdf-find-match");
      return;
    }
    const mark = () => {
      const elements = Array.from(node.querySelectorAll('span[role="presentation"], br'));
      const hits = pdfFindMatchRuns(
        elements.map((element) => (element.tagName === "BR" ? "\n" : (element.textContent ?? ""))),
        props.query,
      );
      elements.forEach((element, index) => element.classList.toggle("pdf-find-match", hits[index]));
    };
    mark();
    const observer = new MutationObserver(mark);
    observer.observe(node, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [props.query]);
  return (
    <>
      <canvas
        ref={canvas}
        aria-label={gt`Page ${{ number: String(index + 1) }}`}
        className="block h-full w-full"
      />
      <div ref={text} data-pdf-text-layer />
      {links.length ? (
        <div className="pointer-events-none absolute inset-0">
          {links.map((link) => {
            const [left, top, width, height] = link.box;
            const key = `${link.box.join()}:${"url" in link ? link.url : link.page}`;
            const style = {
              left: `${left * 100}%`,
              top: `${top * 100}%`,
              width: `${width * 100}%`,
              height: `${height * 100}%`,
            };
            return "url" in link ? (
              <a
                key={key}
                href={link.url}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={link.url}
                className="pointer-events-auto absolute"
                style={style}
                onClick={(event) => {
                  if (!props.onOpenLink) return;
                  event.preventDefault();
                  props.onOpenLink(link.url, event);
                }}
              />
            ) : (
              <a
                key={key}
                href={`#page=${link.page + 1}`}
                aria-label={gt`Page ${{ number: String(link.page + 1) }}`}
                className="pointer-events-auto absolute"
                style={style}
                onClick={(event) => {
                  event.preventDefault();
                  props.onPageLink(link.page);
                }}
                onAuxClick={(event) => {
                  // Middle-clicking an <a> skips onClick and would open #page=N in a new app tab.
                  if (event.button === 1) event.preventDefault();
                }}
              />
            );
          })}
        </div>
      ) : null}
    </>
  );
}

export default function PdfViewer(props: {
  src: string;
  title: string;
  isLocalFile?: boolean | undefined;
  /** Raised when the connection came back: a document that had not loaded by then loads again. */
  reconnects?: number;
  positionKey?: string;
  initialView?: PdfViewState;
  onViewChange?: (view: PdfViewState) => void;
  onOpenLink?: (url: string, event: MouseEvent) => void;
  actions?: ReactNode;
}) {
  const m = useMessages();
  const readMessages = useEffectEvent(() => m);
  const gt = useGT();
  const view = useOwnerWindow();
  const pagePixelRatio = Math.min(2, useOwnerDevicePixelRatio(view));
  const [savedPosition] = useState(() =>
    props.positionKey === undefined ? undefined : positions.get(props.positionKey),
  );
  const [initialView] = useState<PdfViewState>(
    () => savedPosition ?? props.initialView ?? { page: 0, offset: 0, zoom: null, left: 0 },
  );
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [downloadTooLarge, setDownloadTooLarge] = useState<PreviewFailure | null>(null);
  const [loadAnyway, setLoadAnyway] = useState(false);
  const allowLargeFile = props.isLocalFile || loadAnyway;
  const [incorrectPassword, setIncorrectPassword] = useState<boolean | null>(null);
  const submitPassword = useRef<((password: string) => void) | null>(null);
  const [revision, setRevision] = useState(0);
  // Signed URL renewals do not reload the document, but a retry follows them until its fetch succeeds.
  const [src, setSrc] = useState(props.src);
  const [retrying, setRetrying] = useState(false);
  if (retrying && src !== props.src) {
    setSrc(props.src);
    setError(null);
    setDownloadTooLarge(null);
    setPdf(null);
  }
  const [reconnects, setReconnects] = useState(props.reconnects);
  if (reconnects !== props.reconnects) {
    setReconnects(props.reconnects);
    if (pdf === null && downloadTooLarge === null && incorrectPassword === null) {
      setSrc(props.src);
      setError(null);
      setRevision(revision + 1);
    }
  }
  const [ratios, setRatios] = useState<readonly number[]>([]);
  const [zoom, setZoom] = useState(initialView.zoom);
  const [pageWidth, setPageWidth] = useState(612);
  const [viewport, setViewport] = useState({ width: 600, height: 800 });
  const [scrolled, setScrolled] = useState({ top: 0, width: 0, pdf });
  const [findOpen, setFindOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<number[]>([]);
  const [finding, setFinding] = useState(false);
  const [findError, setFindError] = useState<string | null>(null);
  const [match, setMatch] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const find = useRef<HTMLInputElement>(null);
  const findText = useRef<{
    pdf: PDFDocumentProxy;
    pages: { extractedLength: number; folded: string }[];
  } | null>(null);
  const zoomAnchor = useRef<{
    page: number;
    offset: number;
    width: number;
    zoom: number | null;
    // A pinch keeps the page point under the pointer; x and y are on the page at `width`.
    point: { clientX: number; clientY: number; time: number; x: number; y: number } | undefined;
  } | null>(null);
  const lastPinch = useRef<{
    clientX: number;
    clientY: number;
    x: number;
    y: number;
    page: number;
    width: number;
    time: number;
  } | null>(null);
  const initialPage = initialView.page;
  const ready = pdf !== null && error === null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Focus the Find input once it mounts.
  useLayoutEffect(() => {
    if (ready && findOpen) find.current?.focus({ preventScroll: true });
  }, [ready, findOpen]);
  const closeFind = () => {
    scroll.current?.focus({ preventScroll: true });
    setFindOpen(false);
    setQuery("");
    setMatches([]);
    setFindError(null);
    setFinding(false);
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Registers the find shortcut while a document is shown.
  useEffect(() => {
    if (!ready) return;
    return registerCommands(
      {
        "preview.find": (event) => {
          // Hidden panel tabs stay mounted.
          if (!root.current?.getClientRects().length) return false;
          event.preventDefault();
          event.stopPropagation();
          setFindOpen(true);
          find.current?.focus({ preventScroll: true });
          find.current?.select();
        },
      },
      {
        view,
        // Ahead of the chat, which takes the find shortcut while focus is in a dialog.
        capture: true,
        context: () => ({ previewFocus: true, previewOpen: true, rightPanelOpen: true }),
        // A dialog opens with focus on its header, so focus anywhere in the dialog or panel counts,
        // except in the file tree, which has its own search.
        when: () => {
          const focused = view.document.activeElement;
          const host =
            root.current?.closest('[role="dialog"], [data-preview-panel-mode]') ?? root.current;
          return (
            host?.contains(focused) === true &&
            focused?.closest("[data-file-browser-panel]") == null
          );
        },
      },
    );
  }, [ready, view]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Own the PDF fetch, load timeout, and pdf.js document task across source changes, retries, and unmounts.
  useEffect(() => {
    const controller = new AbortController();
    let disposed = false;
    let task: ReturnType<typeof openPdf> | undefined;
    const startTimeout = () =>
      setTimeout(() => {
        setError(readMessages()(msg("This PDF took too long to load. Try again.")));
        controller.abort();
        void task?.destroy();
      }, 30_000);
    let timeout = allowLargeFile ? undefined : startTimeout();
    void readBoundedDocument(src, controller.signal, allowLargeFile ? Infinity : 50 * 1024 * 1024, {
      cache: revision > 0 ? "reload" : "default",
    })
      .then(async (bytes) => {
        controller.signal.throwIfAborted();
        setRetrying(false);
        if (timeout === undefined) timeout = startTimeout();
        task = openPdf(bytes);
        task.onPassword = (updatePassword: (password: string) => void, reason: number) => {
          if (controller.signal.aborted) return;
          clearTimeout(timeout);
          submitPassword.current = (password) => {
            submitPassword.current = null;
            timeout = startTimeout();
            updatePassword(password);
          };
          setIncorrectPassword(reason === PasswordResponses.INCORRECT_PASSWORD);
        };
        const document = await task.promise;
        if (document.numPages > MAX_PAGES)
          throw new Error(
            readMessages()(
              msg("Preview limited to 2,000 pages. Save this PDF to read it in full."),
            ),
          );
        const first = (await document.getPage(1)).getViewport({ scale: 1 });
        const sizes = await Promise.all(
          Array.from({ length: Math.min(initialPage + 1, document.numPages) }, async (_, index) => {
            const size = (await document.getPage(index + 1)).getViewport({ scale: 1 });
            return size.height / size.width;
          }),
        );
        if (controller.signal.aborted) return;
        setPageWidth(first.width);
        setRatios(
          savedPosition?.ratios.length === document.numPages
            ? savedPosition.ratios
            : Array.from(
                { length: document.numPages },
                (_, index) => sizes[index] ?? first.height / first.width,
              ),
        );
        setPdf(document);
      })
      .catch((cause: unknown) => {
        if (!disposed && !controller.signal.aborted) {
          setDownloadTooLarge(previewDownloadFailure(cause));
          setError(
            previewErrorText(cause, readMessages()(msg("Unable to open PDF.")), readMessages()),
          );
        }
      })
      .finally(() => clearTimeout(timeout));
    return () => {
      disposed = true;
      submitPassword.current = null;
      controller.abort();
      clearTimeout(timeout);
      void task?.destroy();
    };
  }, [src, revision, initialPage, savedPosition, allowLargeFile]);
  const retry = () => {
    closeFind();
    setError(null);
    setDownloadTooLarge(null);
    setPdf(null);
    setRetrying(true);
    setRevision((value) => value + 1);
  };
  const showLoadAnyway = downloadTooLarge !== null && !allowLargeFile;
  const loadLargePdf = () => {
    setLoadAnyway(true);
    retry();
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Measure the PDF viewport before paint and observe resizes for fit-width sizing and visible-page selection.
  useLayoutEffect(() => {
    const node = scroll.current;
    if (!node) return;
    const update = () => setViewport({ width: node.clientWidth, height: node.clientHeight });
    update();
    return observeResize(node, update);
  }, []);
  const { scale, width } = pdfPageWidth(viewport.width, pageWidth, zoom);
  const offsets = pdfPageOffsets(ratios, width);
  // A new page width moves every page, so the place in view has a new offset before the DOM scrolls.
  const resized = pdf !== null && scrolled.pdf === pdf && scrolled.width !== width;
  const scrollTop = resized ? pdfResizedScrollTop(ratios, scrolled, width) : scrolled.top;
  const current = currentPdfPage(offsets, ratios.length, scrollTop);
  const visible = visiblePdfPages(ratios, offsets, scrollTop, viewport.height);
  // Stable callbacks let page canvases survive scroll and find updates.
  const [onSize] = useState(
    () => (index: number, ratio: number) =>
      setRatios((old) =>
        old[index] === ratio ? old : old.map((value, i) => (i === index ? ratio : value)),
      ),
  );
  const jumpToPage = useEffectEvent((index: number) => {
    scroll.current?.scrollTo({ top: pdfPageScrollTop(offsets, index) });
  });
  const saveView = (node: HTMLDivElement, notify = true) => {
    const page = currentPdfPage(offsets, ratios.length, node.scrollTop);
    if (!pdf) return;
    const view = {
      page,
      offset: Math.max(0, node.scrollTop - (offsets[page]! - 16)),
      zoom,
      left: node.scrollLeft,
    };
    if (notify) props.onViewChange?.(view);
    if (props.positionKey !== undefined) {
      positions.delete(props.positionKey);
      positions.set(props.positionKey, { ...view, width, ratios });
      const oldest = positions.keys().next();
      if (positions.size > MAX_POSITIONS && !oldest.done) positions.delete(oldest.value);
    }
  };
  const restoreView = useEffectEvent(() => {
    const node = scroll.current;
    if (!pdf || !node) return;
    node.scrollTo({
      top: pdfRestoredScrollTop(ratios, width, initialView, savedPosition?.width),
      left: initialView.left,
    });
    setScrolled({ top: node.scrollTop, width, pdf });
    saveView(node);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Restore the saved PDF scroll position after the loaded document's page layout commits.
  useLayoutEffect(() => {
    if (pdf) restoreView();
  }, [pdf]);
  const showPage = (index: number) => {
    scroll.current?.scrollTo({ top: pdfPageScrollTop(offsets, index) });
  };
  const stepPage = (delta: -1 | 1) => {
    if (!pdf) return;
    const next = current + delta;
    const atLimit = delta < 0 ? next <= 0 : next + 1 >= pdf.numPages;
    if (atLimit) scroll.current?.focus({ preventScroll: true });
    showPage(next);
  };
  const pageLeft = (pageWidthPx: number) => Math.max(16, (viewport.width - pageWidthPx) / 2);
  const changeZoom = (value: number | null, client?: { x: number; y: number; time: number }) => {
    const node = scroll.current;
    const rect = client && node?.getBoundingClientRect();
    const top = (node?.scrollTop ?? 0) + (rect ? client.y - rect.top : 0);
    // Scrolling can clamp at an edge, so a pinch that goes on at the same spot keeps its first page point.
    const last = lastPinch.current;
    const same =
      client &&
      last &&
      last.clientX === client.x &&
      last.clientY === client.y &&
      client.time - last.time < 500;
    const page = same ? last.page : rect ? currentPdfPage(offsets, ratios.length, top) : current;
    zoomAnchor.current = {
      page,
      offset: top - (offsets[page]! - 16),
      width,
      zoom: value,
      point: rect && {
        clientX: client.x,
        clientY: client.y,
        time: client.time,
        x: same
          ? (last.x * width) / last.width
          : node!.scrollLeft + client.x - rect.left - pageLeft(width),
        y: same ? (last.y * width) / last.width : top - offsets[page]!,
      },
    };
    setZoom(value);
  };
  const zoomBy = (factor: number, clientX: number, clientY: number, time: number) => {
    const node = scroll.current;
    if (!pdf || !node) return;
    // Several pinch events can arrive before React commits the previous zoom.
    const pending = zoomAnchor.current;
    const from = pending?.zoom ?? scale;
    // Fit width can sit outside the manual range; a pinch farther out would clamp to the limit and leave Fit.
    if (factor === 1 || (factor < 1 ? from <= PDF_MIN_ZOOM : from >= PDF_MAX_ZOOM)) return;
    const next = Math.min(PDF_MAX_ZOOM, Math.max(PDF_MIN_ZOOM, from * factor));
    if (next === from) return;
    if (pending) {
      pending.zoom = next;
      setZoom(next);
      return;
    }
    changeZoom(next, { x: clientX, y: clientY, time });
  };
  const wheelZoom = useEffectEvent((event: WheelEvent) => {
    if (!event.ctrlKey || !pdf) return;
    event.preventDefault();
    const delta = Math.max(-25, Math.min(25, event.deltaY));
    zoomBy(Math.exp(-delta / 100), event.clientX, event.clientY, event.timeStamp);
  });
  // Safari reports a trackpad pinch as gesture events with a cumulative scale instead of a ctrl wheel.
  const gestureScale = useRef(1);
  const gestureZoom = useEffectEvent((event: Event) => {
    if (!pdf) return;
    event.preventDefault();
    const gesture = event as Event & { scale?: number; clientX?: number; clientY?: number };
    const next = gesture.scale;
    if (typeof next !== "number" || !Number.isFinite(next) || next <= 0) return;
    if (event.type === "gesturestart") {
      gestureScale.current = next;
      return;
    }
    const factor = next / gestureScale.current;
    gestureScale.current = next;
    zoomBy(factor, gesture.clientX ?? 0, gesture.clientY ?? 0, event.timeStamp);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- React wheel listeners are passive and React has no gesture events, so only native listeners can stop a pinch from zooming the page.
  useEffect(() => {
    const node = scroll.current;
    if (!node) return;
    const onWheel = (event: WheelEvent) => wheelZoom(event);
    const onGesture = (event: Event) => gestureZoom(event);
    node.addEventListener("wheel", onWheel, { passive: false });
    node.addEventListener("gesturestart", onGesture, { passive: false });
    node.addEventListener("gesturechange", onGesture, { passive: false });
    return () => {
      node.removeEventListener("wheel", onWheel);
      node.removeEventListener("gesturestart", onGesture);
      node.removeEventListener("gesturechange", onGesture);
    };
  }, []);
  const stepZoom = (direction: -1 | 1) => {
    const next = stepPdfZoom(scale, direction);
    const atLimit = direction < 0 ? next <= PDF_MIN_ZOOM : next >= PDF_MAX_ZOOM;
    if (atLimit) scroll.current?.focus({ preventScroll: true });
    changeZoom(next);
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Restore the DOM scroll anchor after a zoom or resize has committed the new page width.
  useLayoutEffect(() => {
    const anchor = zoomAnchor.current;
    zoomAnchor.current = null;
    const node = scroll.current;
    if (!node || !pdf) return;
    if (anchor && anchor.width !== width) {
      const point = anchor.point;
      const ratio = width / anchor.width;
      lastPinch.current = point ? { ...point, page: anchor.page, width: anchor.width } : null;
      // The region can move while zooming (the toolbar label changes), so measure it again.
      const rect = node.getBoundingClientRect();
      node.scrollTo(
        point
          ? {
              top: offsets[anchor.page]! + point.y * ratio - (point.clientY - rect.top),
              left: pageLeft(width) + point.x * ratio - (point.clientX - rect.left),
            }
          : { top: offsets[anchor.page]! - 16 + anchor.offset * ratio },
      );
      // A parent re-render from onViewChange can land before the scroll event; without this it reads
      // the old width as a resize and moves back to the old top.
      setScrolled({ top: node.scrollTop, width, pdf });
    } else if (resized) node.scrollTo({ top: scrollTop });
    saveView(node, anchor !== null);
  });
  const firstMatch = matches[0];
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Scroll to the first asynchronous search result after its measured page offsets have committed.
  useLayoutEffect(() => {
    if (firstMatch !== undefined) jumpToPage(firstMatch);
  }, [firstMatch]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Debounce pdf.js text extraction and cancel obsolete searches when the query or document changes.
  useEffect(() => {
    if (!pdf || !findOpen) {
      findText.current = null;
      return;
    }
    if (!query.trim()) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      setFinding(true);
      setFindError(null);
      setMatches([]);
      setMatch(0);
      void (async () => {
        if (findText.current?.pdf !== pdf) findText.current = { pdf, pages: [] };
        const { pages } = findText.current;
        const found: number[] = [];
        const sizes: number[] = [];
        let size = 0;
        for (let index = 0; index < pdf.numPages; index++) {
          const page = await pdf.getPage(index + 1);
          const pageSize = page.getViewport({ scale: 1 });
          sizes.push(pageSize.height / pageSize.width);
          if (cancelled) return;
          let text = pages[index];
          const extracted = text ? "" : pdfPageText((await page.getTextContent()).items);
          if (cancelled) return;
          size += text?.extractedLength ?? extracted.length;
          if (size > MAX_FIND_TEXT)
            throw new Error(
              readMessages()(
                msg("This PDF has too much text to search. Save it to search in another app."),
              ),
            );
          text ??= { extractedLength: extracted.length, folded: foldPdfPageText(extracted) };
          pages[index] = text;
          if (!pdfFindIncludes(text.folded, query)) continue;
          found.push(index);
          if (found.length > 1) continue;
          // Pages up to the first hit are measured, so its jump lands before the scan finishes.
          setRatios((old) => [...sizes, ...old.slice(sizes.length)]);
          setMatches([index]);
        }
        if (cancelled) return;
        setRatios(sizes);
        setMatches(found);
      })()
        .catch((cause: unknown) => {
          if (!cancelled) {
            setMatches([]);
            setFindError(
              thrownErrorMessage(cause, readMessages()) ??
                readMessages()(msg("Could not search this PDF.")),
            );
          }
        })
        .finally(() => {
          if (!cancelled) setFinding(false);
        });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [pdf, findOpen, query]);
  const hasQuery = query.trim().length > 0;
  const moveMatch = (direction: -1 | 1) => {
    if (finding || !matches.length) return;
    const next = (match + direction + matches.length) % matches.length;
    setMatch(next);
    showPage(matches[next]!);
  };
  return (
    <div
      ref={root}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      onKeyDown={(event) => {
        if (
          !ready ||
          event.defaultPrevented ||
          event.nativeEvent.isComposing ||
          event.keyCode === 229
        )
          return;
        if (!isNodeOfAnyWindow(event.target) || !event.currentTarget.contains(event.target)) return;
        if (findOpen && event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          closeFind();
        }
      }}
    >
      {ready ? (
        <div className="flex min-h-10 shrink-0 flex-wrap items-center gap-y-1 border-b border-border/60 px-1 py-1 text-xs">
          <span className="mr-auto px-1 whitespace-nowrap tabular-nums" aria-live="polite">
            {gt`${plural(
              { count: pdf.numPages },
              {
                one: part`${{ current: String(current + 1) }} / ${{ count: pdf.numPages }} page`,
                other: part`${{ current: String(current + 1) }} / ${{ count: pdf.numPages }} pages`,
              },
            )}`}
          </span>
          <FileSurfaceAction
            label={gt`Previous page`}
            disabled={current === 0}
            onPress={() => stepPage(-1)}
          >
            <ChevronUpIcon className="size-3.5" />
          </FileSurfaceAction>
          <FileSurfaceAction
            label={gt`Next page`}
            disabled={current + 1 >= pdf.numPages}
            onPress={() => stepPage(1)}
          >
            <ChevronDownIcon className="size-3.5" />
          </FileSurfaceAction>
          <FileSurfaceAction
            label={gt`Zoom out`}
            disabled={scale <= PDF_MIN_ZOOM}
            onPress={() => stepZoom(-1)}
          >
            <MinusIcon className="size-3.5" />
          </FileSurfaceAction>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="shrink-0"
            aria-label={gt`Fit width`}
            onClick={() => {
              changeZoom(null);
              scroll.current?.scrollTo({ left: 0 });
            }}
          >
            {zoom === null ? gt`Fit width` : `${Math.round(scale * 100)}%`}
          </Button>
          <FileSurfaceAction
            label={gt`Zoom in`}
            disabled={scale >= PDF_MAX_ZOOM}
            onPress={() => stepZoom(1)}
          >
            <PlusIcon className="size-3.5" />
          </FileSurfaceAction>
          {props.actions}
        </div>
      ) : null}
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        {ready && findOpen ? (
          <div
            className="absolute top-2 right-3 z-10 w-[min(18rem,calc(100%-1.5rem))]"
            onKeyDown={(event) => {
              const direction = findBarStepFromKey(event.nativeEvent, find.current);
              if (direction === null) return;
              event.preventDefault();
              event.stopPropagation();
              moveMatch(direction);
            }}
          >
            <InputGroup variant="popover" size="lg" role="search" aria-label={gt`Find in PDF`}>
              <InputGroupInput
                ref={find}
                size="sm"
                type="text"
                role="searchbox"
                aria-label={gt`Find in PDF`}
                placeholder={gt`Find in PDF`}
                spellCheck={false}
                autoComplete="off"
                value={query}
                onChange={(event) => {
                  const next = event.target.value;
                  setQuery(next);
                  setMatches([]);
                  setFindError(null);
                  setFinding(next.trim().length > 0);
                }}
              />
              <InputGroupAddon align="inline-end" inset="pill">
                {hasQuery && !findError ? (
                  <span role="status" className="pr-1 text-xs tabular-nums text-muted-foreground">
                    {finding
                      ? gt`Searching…`
                      : `${matches.length ? match + 1 : 0}/${matches.length}`}
                  </span>
                ) : null}
                {hasQuery ? (
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt`Next matching page`}
                    disabled={finding || !matches.length}
                    onClick={() => moveMatch(1)}
                  >
                    <ChevronDownIcon />
                  </Button>
                ) : null}
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt`Close find`}
                  onClick={closeFind}
                >
                  <XIcon />
                </Button>
              </InputGroupAddon>
            </InputGroup>
            {findError ? (
              <p role="status" className="mt-1 rounded-md bg-popover p-2 text-xs text-destructive">
                {findError}
              </p>
            ) : null}
          </div>
        ) : null}
        <div
          ref={scroll}
          role="region"
          aria-label={props.title}
          tabIndex={0}
          aria-keyshortcuts="Space Shift+Space"
          data-workspace-focus-default
          className={cn(
            "relative min-h-0 min-w-0 w-full flex-1 overflow-auto scrollbar-gutter-stable bg-muted/40",
            !ready && "flex flex-col",
          )}
          onScroll={(event) => {
            setScrolled({ top: event.currentTarget.scrollTop, width, pdf });
            saveView(event.currentTarget);
          }}
          onKeyDown={ready ? selectRenderedContentOnSelectAll : undefined}
        >
          {error ? (
            <FileSurfaceFailure
              message={error}
              actions={showLoadAnyway ? undefined : props.actions}
              onRetry={downloadTooLarge ? undefined : retry}
              downloadSize={{ src, sizeBytes: downloadTooLarge?.sizeBytes }}
              onLoadAnyway={showLoadAnyway ? loadLargePdf : undefined}
            />
          ) : incorrectPassword !== null ? (
            <FilePasswordPrompt
              incorrect={incorrectPassword}
              onSubmit={(password) => {
                setIncorrectPassword(null);
                submitPassword.current?.(password);
              }}
            />
          ) : !pdf ? (
            <FileSurfaceLoading />
          ) : (
            <div
              className="relative"
              style={{
                height: `max(${offsets.at(-1) ?? 0}px, calc(100% + ${(offsets.at(-2) ?? 16) - 16}px))`,
                minWidth: width + 32,
              }}
            >
              {visible.map(({ index, ratio }) => (
                <div
                  key={index}
                  className="absolute bg-white shadow-sm"
                  style={
                    {
                      top: offsets[index],
                      left: Math.max(16, (viewport.width - width) / 2),
                      width,
                      height: width * ratio,
                      "--total-scale-factor": 1,
                    } as CSSProperties
                  }
                >
                  <PdfPage
                    document={pdf}
                    index={index}
                    width={width}
                    pixelRatio={pagePixelRatio}
                    query={findError ? "" : query}
                    onSize={onSize}
                    onError={setError}
                    onPageLink={showPage}
                    onOpenLink={props.onOpenLink}
                  />
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
