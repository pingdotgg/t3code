import { pageAttemptUrl } from "@t3tools/client-runtime/state/assets";
import { GUEST_RENDER_ROUTE, GUEST_SHARE_PARAM } from "@t3tools/contracts";
import {
  type HtmlRenderReference,
  HTML_RENDER_COLUMN_WIDTH,
  HTML_RENDER_CONTAIN_SCROLL_FRAGMENT,
  htmlRenderFitHeight,
  htmlRenderHeightFollower,
  htmlRenderResult,
  htmlRenderThemeFragment,
  htmlRenderThemeMessage,
  isHtmlDocumentEnd,
  isHtmlDocumentStart,
  readHtmlRenderContentHeight,
  readHtmlRenderLinkRequest,
} from "@t3tools/shared/htmlRender";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { useHtmlRenderTheme } from "~/hooks/useHtmlRenderTheme";
import { observeResize } from "~/lib/observeResize";

const reconnectListeners = new Set<() => void>();

/** Tells the shared thread's pages that its stream has connected again. */
export function guestStreamReconnected() {
  for (const listener of reconnectListeners) listener();
}

/**
 * A visual the agent published, as the guest sees it. The server sends it with a sandbox CSP and
 * the frame is sandboxed too, so the page runs scripts in an opaque origin. It can size itself
 * and ask to open a web link; it cannot reach the guest's session.
 */
export function GuestHtmlRender({
  itemId,
  reference,
  shareId,
}: {
  readonly itemId: string;
  readonly reference: HtmlRenderReference;
  readonly shareId: string;
}) {
  const theme = useHtmlRenderTheme();
  const boxRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [width, setWidth] = useState(HTML_RENDER_COLUMN_WIDTH);
  const [contentHeight, setContentHeight] = useState<number>();
  // The theme rides in the fragment for the first paint; later changes are posted. The page sits
  // inline among the shared messages, so its scrollIntoView calls are contained.
  const [fragment] = useState(
    () => `${htmlRenderThemeFragment(theme)}${HTML_RENDER_CONTAIN_SCROLL_FRAGMENT}`,
  );
  // The same URL would start no new load, so each try has its own.
  const [attempt, setAttempt] = useState(0);
  const src = `${pageAttemptUrl(`${GUEST_RENDER_ROUTE}?${GUEST_SHARE_PARAM}=${encodeURIComponent(shareId)}&item=${encodeURIComponent(itemId)}`, attempt)}${fragment}`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the frame box and follows its width with a ResizeObserver before paint
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    setWidth(box.clientWidth);
    return observeResize(box, ([entry]) => {
      if (entry) setWidth(entry.contentRect.width);
    });
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- posts theme changes to the iframe's window
  useEffect(() => {
    frameRef.current?.contentWindow?.postMessage(htmlRenderThemeMessage(theme), "*");
  }, [theme]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window message listener for the iframe's height reports and link requests
  useEffect(() => {
    const followHeight = htmlRenderHeightFollower();
    // A page that began to arrive and did not end was cut or is stuck. One that never began may
    // come from a server that cannot tell, so it stays.
    let isUnfinished = false;
    const onReconnect = () => {
      if (!isUnfinished) return;
      isUnfinished = false;
      setAttempt((value) => value + 1);
    };
    reconnectListeners.add(onReconnect);
    const onMessage = (event: MessageEvent) => {
      const frame = frameRef.current;
      if (frame === null || event.source !== frame.contentWindow) return;
      if (isHtmlDocumentStart(event.data) || isHtmlDocumentEnd(event.data)) {
        isUnfinished = isHtmlDocumentStart(event.data);
        return;
      }
      const height = readHtmlRenderContentHeight(event.data);
      if (height !== undefined) {
        setContentHeight(followHeight(height, event.timeStamp));
        return;
      }
      // Only while the reader is using this frame, so a page cannot open links on its own.
      const link = readHtmlRenderLinkRequest(event.data);
      if (
        link === undefined ||
        document.activeElement !== frame ||
        navigator.userActivation?.isActive === false
      ) {
        return;
      }
      window.open(link.url, "_blank", "noopener,noreferrer");
      frame.contentWindow?.postMessage(htmlRenderResult(link.id), "*");
    };
    window.addEventListener("message", onMessage);
    return () => {
      window.removeEventListener("message", onMessage);
      reconnectListeners.delete(onReconnect);
    };
  }, []);

  return (
    <div
      ref={boxRef}
      style={{
        height: htmlRenderFitHeight(reference, width, contentHeight),
      }}
    >
      <iframe
        ref={frameRef}
        src={src}
        title={reference.title}
        sandbox="allow-scripts allow-forms allow-popups allow-downloads"
        className="block size-full rounded-lg border border-border"
      />
    </div>
  );
}
