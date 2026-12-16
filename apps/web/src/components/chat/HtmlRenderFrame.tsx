import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import {
  HTML_RENDER_COLUMN_WIDTH,
  HTML_RENDER_FULLSCREEN_PARAM,
  htmlRenderFileName,
  htmlRenderFrameHeight,
  type HtmlRenderReference,
} from "@t3tools/shared/htmlRender";
import { T, useGT, Var } from "gt-react";
import { Maximize2Icon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useLongLivedAssetUrl } from "~/assets/longLivedAssetUrls";
import { useOwnerWindow } from "~/lib/ownerWindow";

import { HtmlRenderDocument } from "../files/BrowserDocumentFrame";
import { Button } from "../ui/button";
import { HtmlRenderDialog } from "./HtmlRenderDialog";
import { observeResize } from "~/lib/observeResize";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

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

type MovableParent = HTMLElement & { moveBefore?: (node: Node, child: Node | null) => void };

// moveBefore keeps the iframe's document alive; appendChild, where it is missing, reloads the page.
function placeFrame(slot: MovableParent, host: HTMLElement) {
  if (host.parentNode === slot) return;
  if (host.isConnected && slot.moveBefore) {
    try {
      slot.moveBefore(host, null);
      return;
    } catch {}
  }
  slot.appendChild(host);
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
  const [src, setSrc] = useState<string | null>(null);
  const assetUrl = useLongLivedAssetUrl(src === null ? props.environmentId : null, resource);
  if (src === null && assetUrl._tag === "Success") {
    // Asks for the Escape bridge full screen needs; the frame ignores it inline.
    const url = new URL(assetUrl.url, window.location.href);
    url.searchParams.set(HTML_RENDER_FULLSCREEN_PARAM, "");
    setSrc(url.href);
  }
  const failed = src === null && assetUrl._tag === "Failure";
  // One iframe serves inline and full screen, so the page never runs twice and keeps its state.
  // It lives in this host, which moves between the inline box and the dialog.
  const ownerDocument = useOwnerWindow().document;
  const [frameHost] = useState(() => {
    const host = ownerDocument.createElement("div");
    host.className = "size-full";
    return host;
  });
  const frameRef = useRef<HTMLIFrameElement>(null);
  const inlineSlot = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [expandedContentHeight, setExpandedContentHeight] = useState<number>();
  const collapse = () => {
    // Before the dialog's DOM is removed, which would unload the page.
    if (inlineSlot.current) placeFrame(inlineSlot.current, frameHost);
    setExpanded(false);
  };
  const { onFullscreenChange } = props;
  // Tied to the viewer's lifetime: unmounting while expanded must still release
  // the timeline's follow pin, which a close handler alone never reaches.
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
          <div
            ref={(slot) => {
              inlineSlot.current = slot;
              if (slot && !expanded) placeFrame(slot, frameHost);
            }}
            className="size-full"
          />
          {createPortal(
            <HtmlRenderDocument
              frameRef={frameRef}
              src={src}
              title={title}
              threadRef={props.threadRef}
              className={expanded ? "block size-full outline-none" : "block size-full"}
              containScroll
              onContentHeight={(height) => {
                // The inline box keeps its height while the page is measured at the dialog's width.
                if (expanded) {
                  setExpandedContentHeight(height);
                  return;
                }
                rememberContentHeight(attachmentId, height);
                setContentHeight(height);
              }}
              onUnhandledEscape={expanded ? collapse : undefined}
              onFullscreenChange={onFullscreenChange}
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
                  onClick={() => {
                    setExpandedContentHeight(contentHeight);
                    setExpanded(true);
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
          {expanded ? (
            <HtmlRenderDialog
              htmlRender={props.htmlRender}
              contentHeight={expandedContentHeight}
              frameRef={frameRef}
              onClose={collapse}
            >
              <div
                ref={(slot) => {
                  if (slot) placeFrame(slot, frameHost);
                }}
                className="size-full"
              />
            </HtmlRenderDialog>
          ) : null}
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
