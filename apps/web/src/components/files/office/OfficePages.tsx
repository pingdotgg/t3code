/* oxlint-disable react/no-array-index-key -- A page keeps its ordinal throughout incremental layout. */
import { useGT } from "gt-react";
import { observeResize } from "~/lib/observeResize";
import {
  useContext,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { createPositionMemory, PreviewPositionKey } from "../previewPosition";

/** The page at the top of the view, and how far into it in unscaled page pixels. */
const savedPositions = createPositionMemory<{ readonly index: number; readonly y: number }>();

export type PageSize = {
  readonly width: number;
  readonly height: number;
  readonly background?: string | undefined;
};
export type PaintPage = (
  index: number,
  canvas: HTMLCanvasElement,
  scale: number,
  signal: AbortSignal,
) => Promise<void>;

const pageScale = (page: PageSize, width: number) =>
  Math.min(1, Math.max(0, width - 48) / page.width);

export function OfficePages(props: {
  pages: readonly PageSize[];
  paint: PaintPage;
  kind: "slide" | "page";
  overlay?: (index: number) => ReactNode;
  footer?: (index: number) => ReactNode;
  scrollRef?: RefObject<((index: number, y?: number) => void) | null>;
  onPageChange?: (index: number) => void;
  onError: (error: unknown) => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const rows = useRef(new Map<number, HTMLDivElement>());
  const [width, setWidth] = useState(0);
  const [settledWidth, setSettledWidth] = useState(0);
  const [mounted, setMounted] = useState(6);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Measure the scroll container before paint and observe its width, debouncing raster resizing and releasing the observer and timer on unmount.
  useLayoutEffect(() => {
    const root = scroller.current;
    if (!root) return;
    // Pages mount in timer batches that can run before the first resize callback; at width 0 every page has zero height and early page jumps land short.
    setWidth(root.clientWidth);
    let timer: ReturnType<typeof setTimeout>;
    const unobserve = observeResize(root, ([entry]) => {
      if (!entry) return;
      const next = entry.contentRect.width;
      setWidth(next);
      clearTimeout(timer);
      timer = setTimeout(() => setSettledWidth(next), 150);
    });
    return () => {
      clearTimeout(timer);
      unobserve();
    };
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Yield between page mounting batches with a timer so large documents do not block the browser.
  useEffect(() => {
    if (mounted >= props.pages.length) return;
    const timer = setTimeout(() => setMounted((n) => Math.min(props.pages.length, n + 50)), 0);
    return () => clearTimeout(timer);
  }, [mounted, props.pages.length]);
  // A page laid out or mounted after the request takes the scroll when its row mounts, unless the reader moves first.
  const pendingScroll = useRef<{ index: number; y: number; top: number }>(undefined);
  // The caller already chose the page for a jump; its scroll event must not re-derive one, since a jump clamped at the bottom would read as the last page.
  const programmaticScrollTop = useRef<number>(undefined);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Drop a scroll request for a page the new page list does not have, so a later document never takes it.
  useEffect(() => {
    if ((pendingScroll.current?.index ?? 0) >= props.pages.length)
      pendingScroll.current = undefined;
  }, [props.pages]);
  const positionKey = useContext(PreviewPositionKey);
  const [saved] = useState(() => savedPositions.get(positionKey));
  const restoring = useRef(saved);
  const cancelPendingScroll = () => {
    pendingScroll.current = undefined;
    restoring.current = undefined;
  };
  const scrollToRow = (row: HTMLDivElement, page: PageSize, y: number) => {
    const root = scroller.current;
    if (!root) return;
    const before = root.scrollTop;
    root.scrollTo({ top: row.offsetTop + y * pageScale(page, width) - 24 });
    if (root.scrollTop !== before) programmaticScrollTop.current = root.scrollTop;
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Return a reopened document to its saved page. Pages arrive in batches, so an attempt that lands short repeats as more mount.
  useLayoutEffect(() => {
    const root = scroller.current;
    const target = restoring.current;
    const row = target && rows.current.get(target.index);
    const page = target && target.index < mounted ? props.pages[target.index] : undefined;
    if (!root || !row || !page || width === 0) return;
    const top = Math.max(0, row.offsetTop + target.y * pageScale(page, width) - 24);
    root.scrollTo({ top });
    if (Math.abs(root.scrollTop - top) <= 1) restoring.current = undefined;
  }, [props.pages, mounted, width]);
  const topPage = (root: HTMLDivElement) => {
    let low = 0;
    let high = rows.current.size;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      const row = rows.current.get(mid);
      if (row && row.offsetTop + row.offsetHeight > root.scrollTop + 24) high = mid;
      else low = mid + 1;
    }
    return low;
  };
  const savePosition = (root: HTMLDivElement, index: number) => {
    const row = rows.current.get(index);
    const page = props.pages[index];
    const scale = page ? pageScale(page, width) : 0;
    if (restoring.current || !row || scale === 0) return;
    savedPositions.set(positionKey, { index, y: (root.scrollTop + 24 - row.offsetTop) / scale });
  };
  useImperativeHandle(
    props.scrollRef,
    () =>
      (index: number, y = 0) => {
        const row = rows.current.get(index);
        const page = props.pages[index];
        restoring.current = undefined;
        pendingScroll.current =
          row && page ? undefined : { index, y, top: scroller.current?.scrollTop ?? 0 };
        if (row && page) scrollToRow(row, page, y);
      },
    [props.pages, width],
  );
  return (
    <div
      ref={scroller}
      tabIndex={0}
      aria-keyshortcuts="Space Shift+Space"
      className="relative min-h-0 flex-1 overflow-auto bg-muted/60 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      data-office-pages
      onWheel={cancelPendingScroll}
      onPointerDown={cancelPendingScroll}
      onKeyDown={cancelPendingScroll}
      onScroll={() => {
        const root = scroller.current;
        if (!root) return;
        const top = topPage(root);
        // Notes below the final slide still belong to it.
        savePosition(root, Math.min(top, rows.current.size - 1));
        const programmaticTop = programmaticScrollTop.current;
        if (programmaticTop !== undefined) {
          programmaticScrollTop.current = undefined;
          if (Math.abs(root.scrollTop - programmaticTop) <= 1) return;
        }
        if (!props.onPageChange) return;
        if (
          root.scrollHeight > root.clientHeight &&
          root.scrollTop + root.clientHeight >= root.scrollHeight - 1
        ) {
          props.onPageChange(Math.min(mounted, props.pages.length) - 1);
          return;
        }
        if (top < rows.current.size) props.onPageChange(top);
      }}
    >
      <div className="flex flex-col items-center gap-4 py-6">
        {props.pages.slice(0, mounted).map((page, index) => (
          <OfficePage
            key={index}
            page={page}
            index={index}
            root={scroller}
            register={(el) => {
              if (!el) {
                rows.current.delete(index);
                return;
              }
              rows.current.set(index, el);
              const pending = pendingScroll.current;
              if (pending?.index !== index) return;
              pendingScroll.current = undefined;
              if (scroller.current?.scrollTop === pending.top) scrollToRow(el, page, pending.y);
            }}
            scale={pageScale(page, width)}
            rasterScale={Math.min(1, Math.max(0, (settledWidth || width) - 48) / page.width)}
            {...props}
          />
        ))}
      </div>
    </div>
  );
}

function OfficePage(props: {
  page: PageSize;
  index: number;
  root: RefObject<HTMLDivElement | null>;
  register: (element: HTMLDivElement | null) => void;
  scale: number;
  rasterScale: number;
  paint: PaintPage;
  kind: "slide" | "page";
  overlay?: (index: number) => ReactNode;
  footer?: (index: number) => ReactNode;
  onError: (error: unknown) => void;
}) {
  const { root, rasterScale, index, onError, page, paint, scale, register, kind, overlay, footer } =
    props;
  const gt = useGT();
  const row = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [near, setNear] = useState(false);
  const [ratio, setRatio] = useState(window.devicePixelRatio || 1);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Observe the page's viewport proximity to limit painting and text layers to nearby pages.
  useEffect(() => {
    if (!row.current) return;
    const observer = new IntersectionObserver(
      ([entry]) => setNear(entry?.isIntersecting ?? false),
      { root: root.current, rootMargin: "100% 0px" },
    );
    observer.observe(row.current);
    return () => observer.disconnect();
  }, [root]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Subscribe to display density changes so canvas rasters match the current screen.
  useEffect(() => {
    const query = matchMedia(`(resolution: ${ratio}dppx)`);
    const change = () => setRatio(window.devicePixelRatio || 1);
    query.addEventListener("change", change);
    return () => query.removeEventListener("change", change);
  }, [ratio]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Paint the visible page canvas at the current raster scale and cancel obsolete paint requests.
  useEffect(() => {
    const target = canvas.current;
    if (!target || !page || !near || ratio <= 0 || rasterScale <= 0) return;
    const controller = new AbortController();
    void paint(index, target, rasterScale, controller.signal).catch((cause: unknown) => {
      if (!controller.signal.aborted) onError(cause);
    });
    return () => controller.abort();
  }, [near, index, page, paint, rasterScale, onError, ratio]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Release the canvas backing store when its page moves away from the viewport.
  useEffect(() => {
    const target = canvas.current;
    if (!near && target) {
      target.width = 0;
      target.height = 0;
    }
  }, [near]);
  return (
    <div className="flex shrink-0 flex-col gap-3" style={{ width: page.width * scale }}>
      <div
        ref={(el) => {
          row.current = el;
          register(el);
        }}
        role="group"
        aria-label={
          kind === "slide"
            ? gt`Slide ${{ number: String(index + 1) }}`
            : gt`Page ${{ number: String(index + 1) }}`
        }
        className="relative shrink-0 shadow-md"
        style={{
          width: page.width * scale,
          height: page.height * scale,
          background: page.background ?? "#fff",
        }}
      >
        <canvas ref={canvas} aria-hidden="true" className="absolute inset-0 block size-full" />
        {near ? overlay?.(index) : null}
      </div>
      {footer?.(index)}
    </div>
  );
}
