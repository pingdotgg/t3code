import type { EnvironmentId } from "@t3tools/contracts";
import {
  HTML_RENDER_COLUMN_WIDTH,
  HTML_RENDER_CONTAIN_SCROLL_FRAGMENT,
  HTML_RENDER_FIND_PARAM,
  htmlRenderThemeFragment,
} from "@t3tools/shared/htmlRender";
import {
  countThreadSearchOccurrences,
  findThreadSearchOccurrences,
} from "@t3tools/shared/threadSearch";
import {
  createContext,
  use,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { useLongLivedAssetUrl } from "~/assets/longLivedAssetUrls";
import { useHtmlRenderTheme } from "~/hooks/useHtmlRenderTheme";
import { useStableCallback } from "~/hooks/useStableCallback";

type Segments = readonly string[];
type RecordText = (attachmentId: string, segments: Segments) => void;
const empty = new Map<string, Segments>();

export function useRenderIndex(threadKey: string | null, query: string) {
  const [index, setIndex] = useState({ threadKey, pages: empty });
  if (index.threadKey !== threadKey) setIndex({ threadKey, pages: empty });
  const pages = index.threadKey === threadKey ? index.pages : empty;
  const record = (attachmentId: string, segments: Segments) => {
    setIndex((previous) => {
      if (previous.threadKey !== threadKey) return previous;
      const old = previous.pages.get(attachmentId);
      if (!old && previous.pages.size >= 256) return previous;
      if (old?.length === segments.length && old.every((text, i) => text === segments[i]))
        return previous;
      return { threadKey, pages: new Map(previous.pages).set(attachmentId, segments) };
    });
  };
  // Batch newly read pages into the next live refresh. A new query can use all of them now.
  const [snapshot, setSnapshot] = useState({ threadKey, query, pages });
  const changed = snapshot.threadKey !== threadKey || snapshot.query !== query;
  if (changed) setSnapshot({ threadKey, query, pages });
  const published = changed ? pages : snapshot.pages;
  return { pages, record, published, publish: () => setSnapshot({ threadKey, query, pages }) };
}

export function countRenderMatches(pages: ReadonlyMap<string, Segments>, query: string) {
  return Array.from(pages, ([attachmentId, segments]) => ({
    attachmentId,
    count: segments.reduce((sum, text) => sum + countThreadSearchOccurrences(text, query), 0),
  }));
}

export const RenderFindContext = createContext<{
  record: RecordText;
  query: string;
  activeRow: string | undefined;
  occurrence: number;
  navigationId: number;
} | null>(null);

export function renderFindUrl(src: string) {
  const url = new URL(src, window.location.href);
  url.searchParams.set(HTML_RENDER_FIND_PARAM, "1");
  return url.href;
}

function validSegments(value: unknown): value is Segments {
  if (!Array.isArray(value) || value.length > 4096) return false;
  let remaining = 65_536;
  for (const part of value) {
    if (typeof part !== "string") return false;
    remaining -= part.length;
    if (remaining < 0) return false;
  }
  return true;
}

function matchesFor(segments: Segments, query: string, active: number) {
  const matches: number[][] = [];
  let occurrence = 0;
  let selected = -1;
  for (const [i, text] of segments.entries()) {
    const lengths: number[] = [];
    const offsets = findThreadSearchOccurrences(text, query, lengths);
    for (const [j, offset] of offsets.entries()) {
      if (occurrence === active) selected = matches.length;
      if (matches.length < 1000 || occurrence === active) matches.push([i, offset, lengths[j]!]);
      occurrence++;
    }
  }
  return { matches, active: selected };
}

const bridges = new WeakMap<Document, HTMLScriptElement>();

// React portals still execute in the main window. The sandbox accepts a port only
// from its parent, so run the port transfer in the pop-out's own document.
function sendPort(frame: HTMLIFrameElement, port: MessagePort) {
  const doc = frame.ownerDocument;
  if (doc === document) {
    frame.contentWindow?.postMessage("t3-thread-find", "*", [port]);
    return;
  }
  let bridge = bridges.get(doc);
  if (!bridge) {
    bridge = doc.createElement("script");
    bridge.textContent = `document.currentScript.addEventListener("connect", ({detail}) => {
      detail.frame.contentWindow?.postMessage("t3-thread-find", "*", [detail.port]);
    });`;
    doc.head.append(bridge);
    bridge.remove();
    bridges.set(doc, bridge);
  }
  bridge.dispatchEvent(new CustomEvent("connect", { detail: { frame, port } }));
}

// Only the window we give the port can reply. Its text and geometry are still untrusted.
function connect(frame: HTMLIFrameElement, receive: (data: Record<string, unknown>) => void) {
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = ({ data }: MessageEvent<unknown>) => {
    if (data && typeof data === "object") receive(data as Record<string, unknown>);
  };
  sendPort(frame, port2);
  return port1;
}

export function HtmlRenderFind({
  frameRef,
  attachmentId,
  rowId,
}: {
  frameRef: RefObject<HTMLIFrameElement | null>;
  attachmentId: string;
  rowId: string;
}) {
  const find = use(RenderFindContext);
  const marker = useRef<HTMLSpanElement>(null);

  const active = find?.activeRow === rowId ? find.occurrence : -1;
  const query = find?.query ?? "";
  const navigationId = find?.navigationId;
  const selection = useStableCallback(() => ({ query, active, navigationId }));
  const paint = useRef<((current: ReturnType<typeof selection>, navigate: boolean) => void) | null>(
    null,
  );
  const record = find?.record;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the mounted sandbox only during Find and reconnects on navigation
  useEffect(() => {
    const frame = frameRef.current;
    const target = marker.current;
    if (!frame || !target || !record) return;
    let port: MessagePort | undefined;
    let request = 0;
    const disconnect = () => {
      paint.current = null;
      target.removeAttribute("data-find-position");
      port?.postMessage(null);
      port?.close();
    };
    const start = () => {
      disconnect();
      port = connect(frame, ({ segments, revision, top, height, selection: id }) => {
        if (validSegments(segments) && typeof revision === "number") {
          const texts = [...segments];
          record(attachmentId, texts);
          paint.current = (current, navigate) => {
            if (navigate) {
              target.removeAttribute("data-find-position");
              request += 1;
            }
            port?.postMessage({
              revision,
              selection: request,
              ...matchesFor(texts, current.query, current.active),
            });
          };
          paint.current(selection(), false);
        } else if (
          id === request &&
          typeof top === "number" &&
          Number.isFinite(top) &&
          typeof height === "number" &&
          Number.isFinite(height)
        ) {
          const current = selection();
          if (current.active < 0 || top < 0 || top >= frame.clientHeight || height <= 0) return;
          target.style.top = top + "px";
          target.style.height = Math.min(height, frame.clientHeight - top) + "px";
          target.dataset.findPosition = current.navigationId + ":" + current.active;
        }
      });
    };
    start();
    frame.addEventListener("load", start);
    return () => {
      frame.removeEventListener("load", start);
      disconnect();
    };
  }, [attachmentId, frameRef, record, selection]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sends only page-local offsets to the frame when Find steps
  useEffect(() => {
    paint.current?.({ query, active, navigationId }, true);
  }, [query, active, navigationId]);
  return find ? (
    <span aria-hidden ref={marker} className="pointer-events-none absolute left-0 w-px" />
  ) : null;
}

// A virtualized row may never have loaded on this device. Read missing pages in isolation,
// without the inline viewer's shortcuts, forms, links or other host actions.
export function UnmountedRenderFind({
  attachmentId,
  environmentId,
  record,
}: {
  attachmentId: string;
  environmentId: EnvironmentId;
  record: RecordText;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const theme = useHtmlRenderTheme();
  const asset = useLongLivedAssetUrl(environmentId, {
    _tag: "attachment",
    attachmentId,
    fileName: "Page.html",
    mimeType: "text/html",
    disposition: "inline",
  });
  const src =
    asset._tag === "Success"
      ? renderFindUrl(asset.url) +
        htmlRenderThemeFragment(theme) +
        HTML_RENDER_CONTAIN_SCROLL_FRAGMENT
      : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a missing or unresponsive page must not stall the rest of the scan
  useLayoutEffect(() => {
    const element = src ? frame.current : null;
    let port: MessagePort | undefined;
    const timeout = setTimeout(() => record(attachmentId, []), asset._tag === "Failure" ? 0 : 4000);
    const start = () => {
      port?.close();
      if (element)
        port = connect(element, ({ segments }) => {
          if (validSegments(segments)) record(attachmentId, [...segments]);
        });
    };
    element?.addEventListener("load", start);
    return () => {
      clearTimeout(timeout);
      element?.removeEventListener("load", start);
      port?.close();
    };
  }, [attachmentId, asset._tag, record, src]);
  return src ? (
    <iframe
      inert
      aria-hidden
      title=""
      sandbox="allow-scripts"
      ref={frame}
      src={src}
      className="pointer-events-none fixed top-0 left-0 opacity-0"
      width={HTML_RENDER_COLUMN_WIDTH}
    />
  ) : null;
}
