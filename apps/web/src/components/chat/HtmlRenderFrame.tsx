import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import {
  HTML_RENDER_COLUMN_WIDTH,
  HTML_RENDER_FULLSCREEN_PARAM,
  htmlRenderFileName,
  htmlRenderFrameHeight,
  type HtmlRenderReference,
  type HtmlRenderScrollTarget,
} from "@t3tools/shared/htmlRender";
import { T, useGT, Var } from "gt-react";
import { Maximize2Icon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useAssetUrlRefresh } from "~/assets/assetUrls";
import { useLongLivedAssetUrl } from "~/assets/longLivedAssetUrls";

import { HtmlRenderDocument } from "../files/BrowserDocumentFrame";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { HtmlRenderDialog } from "./HtmlRenderDialog";
import { observeResize } from "~/lib/observeResize";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const MIN_URL_LIFE_MS = 5 * 60_000;
const MAX_MEASURED_CONTENT_HEIGHTS = 200;

// The height each render's page last reported, so a remounted frame opens at it before its page loads.
const measuredContentHeights = new Map<string, number>();

function rememberContentHeight(attachmentId: string, height: number) {
  measuredContentHeights.delete(attachmentId);
  measuredContentHeights.set(attachmentId, height);
  if (measuredContentHeights.size > MAX_MEASURED_CONTENT_HEIGHTS) {
    const oldest = measuredContentHeights.keys().next().value;
    if (oldest !== undefined) measuredContentHeights.delete(oldest);
  }
}

function fullscreenAssetUrl(url: string) {
  const fullscreenUrl = new URL(url, window.location.href);
  fullscreenUrl.searchParams.set(HTML_RENDER_FULLSCREEN_PARAM, "");
  return fullscreenUrl.href;
}

// moveBefore keeps the page running; a plain reinsert, the recovery here, loads it again.
function moveFrame(frameHost: HTMLElement, slot: HTMLElement) {
  try {
    slot.moveBefore(frameHost, null);
  } catch {
    slot.append(frameHost);
  }
}

// The browser aligns a stand-in for the page's element, as it would have aligned the element.
function scrollFrameHostTo(frameHost: HTMLElement, target: HtmlRenderScrollTarget) {
  const marker = document.createElement("div");
  marker.style.cssText = `position:absolute;visibility:hidden;pointer-events:none;top:${target.top}px;left:${target.left}px;width:${target.right - target.left}px;height:${target.bottom - target.top}px`;
  frameHost.append(marker);
  marker.scrollIntoView({
    block: target.block ?? "start",
    inline: target.inline ?? "nearest",
    behavior: target.behavior ?? "auto",
  });
  marker.remove();
}

export function HtmlRenderFrame(props: {
  readonly environmentId: EnvironmentId;
  readonly htmlRender: HtmlRenderReference;
  readonly threadRef: ScopedThreadRef | undefined;
  readonly onFullscreenChange?: (fullscreen: boolean) => void;
}) {
  const gt = useGT();
  const { attachmentId, title } = props.htmlRender;
  const [width, setWidth] = useState(HTML_RENDER_COLUMN_WIDTH);
  const observeBox = (box: HTMLDivElement) => {
    setWidth(box.clientWidth);
    return observeResize(box, ([entry]) => {
      if (entry) setWidth(entry.contentRect.width);
    });
  };
  // Client fonts can exceed the server-measured height and cause nested scrolling.
  const [contentHeight, setContentHeight] = useState(() =>
    measuredContentHeights.get(attachmentId),
  );
  const height = htmlRenderFrameHeight(props.htmlRender, width, contentHeight);
  const fileName = htmlRenderFileName(title);
  const resource = {
    _tag: "attachment" as const,
    attachmentId,
    fileName,
    mimeType: "text/html",
    disposition: "inline" as const,
  };
  // The frame keeps the first URL it loads, so later mints do not reload the page.
  const [loaded, setLoaded] = useState<{ src: string; expiresAt: number } | null>(null);
  const assetUrl = useLongLivedAssetUrl(loaded === null ? props.environmentId : null, resource);
  if (loaded === null && assetUrl._tag === "Success") {
    // The same frame is shown full screen, so it loads the document served for that.
    setLoaded({ src: fullscreenAssetUrl(assetUrl.url), expiresAt: assetUrl.expiresAt });
  }
  const src = loaded?.src ?? null;
  const failed = loaded === null && assetUrl._tag === "Failure";
  const refresh = useAssetUrlRefresh(props.environmentId, resource);
  // The page's one frame lives in an element that moves between this row and the full-screen
  // dialog. React renders into it through a portal, so it never makes a second iframe.
  const [frameHost] = useState(() => {
    const host = document.createElement("div");
    host.className = "relative size-full";
    return host;
  });
  const frameRef = useRef<HTMLIFrameElement>(null);
  const inlineSlot = useRef<HTMLDivElement>(null);
  const attachInlineSlot = (slot: HTMLDivElement) => {
    inlineSlot.current = slot;
    if (frameHost.parentNode === null) slot.append(frameHost);
    return () => {
      inlineSlot.current = null;
    };
  };
  // React detaches this ref before it removes the dialog, so the frame leaves while still connected.
  const attachFullscreenSlot = (slot: HTMLDivElement) => {
    moveFrame(frameHost, slot);
    return () => {
      if (inlineSlot.current?.isConnected) moveFrame(frameHost, inlineSlot.current);
    };
  };
  // The inline page cannot scroll its host. Served by a server that does not make it report its
  // scrollIntoView calls, it reports a height and nothing else, and could not scroll the dialog.
  const [reportsScroll, setReportsScroll] = useState(false);
  const scrollFixed = contentHeight !== undefined && !reportsScroll;
  // With `src` the dialog loads its own copy; without, this row's frame is moved into it.
  const [fullscreen, setFullscreen] = useState<
    { readonly src: string } | { readonly contentHeight: number | undefined } | null
  >(null);
  const moved = fullscreen !== null && !("src" in fullscreen);
  const closeFullscreen = () => setFullscreen(null);
  const { onFullscreenChange } = props;
  // Tied to the viewer's lifetime: unmounting while expanded must still release
  // the timeline's follow pin, which a close handler alone never reaches.
  const expanded = fullscreen !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds the parent's fullscreen pin while expanded and releases it on collapse or unmount
  useEffect(() => {
    if (!expanded) return;
    onFullscreenChange?.(true);
    return () => onFullscreenChange?.(false);
  }, [expanded, onFullscreenChange]);

  return (
    <div ref={observeBox} className="group/html-render relative" style={{ height }}>
      {src !== null ? (
        <>
          <div ref={attachInlineSlot} className="size-full" />
          {createPortal(
            <HtmlRenderDocument
              frameRef={frameRef}
              src={src}
              title={title}
              threadRef={props.threadRef}
              className={moved ? "block size-full outline-none" : "block size-full"}
              containScroll
              onScrollIntoView={(target) => {
                if (target === "reports") setReportsScroll(true);
                else if (moved) scrollFrameHostTo(frameHost, target);
              }}
              onContentHeight={(height) => {
                if (moved) {
                  setFullscreen((current) =>
                    current === null || "src" in current ? current : { contentHeight: height },
                  );
                  return;
                }
                rememberContentHeight(attachmentId, height);
                setContentHeight(height);
              }}
              onFullscreenChange={onFullscreenChange}
              onUnhandledEscape={moved ? closeFullscreen : undefined}
            />,
            frameHost,
          )}
          <div className="absolute end-2 top-2 flex gap-1 opacity-0 transition-opacity duration-150 focus-within:opacity-100 group-hover/html-render:opacity-100 pointer-coarse:opacity-100">
            <SharedTooltipTrigger
              render={
                <Button
                  aria-label={gt`Open full screen`}
                  size="icon-xs"
                  variant="glass"
                  onClick={async () => {
                    // Without moveBefore the page would reload on the way in and out, and one
                    // that cannot scroll the dialog would be stuck in it, so those keep a second copy.
                    if (!scrollFixed && "moveBefore" in frameHost) {
                      setFullscreen({ contentHeight });
                      return;
                    }
                    const url =
                      loaded !== null && loaded.expiresAt - Date.now() > MIN_URL_LIFE_MS
                        ? src
                        : await refresh().catch(() => null);
                    if (url !== null) setFullscreen({ src: fullscreenAssetUrl(url) });
                    else
                      toastManager.add({
                        type: "error",
                        title: gt`Page unavailable`,
                        description: gt`Reconnect to the environment and try again.`,
                      });
                  }}
                />
              }
              label={
                <>
                  <T>Open full screen</T>
                </>
              }
              side="left"
            >
              <Maximize2Icon className="size-3.5" />
            </SharedTooltipTrigger>
          </div>
          {fullscreen === null ? null : "src" in fullscreen ? (
            <HtmlRenderDialog
              src={fullscreen.src}
              htmlRender={props.htmlRender}
              threadRef={props.threadRef}
              onClose={closeFullscreen}
            />
          ) : (
            <HtmlRenderDialog
              frame={{
                ref: frameRef,
                slot: attachFullscreenSlot,
                contentHeight: fullscreen.contentHeight,
              }}
              htmlRender={props.htmlRender}
              threadRef={props.threadRef}
              onClose={closeFullscreen}
            />
          )}
        </>
      ) : failed ? (
        <p className="flex size-full items-center justify-center text-muted-foreground text-xs">
          <T>
            Unable to load <Var>{title}</Var>
          </T>
        </p>
      ) : null}
    </div>
  );
}
