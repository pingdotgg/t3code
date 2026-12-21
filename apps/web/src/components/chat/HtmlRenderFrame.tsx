import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import {
  HTML_RENDER_COLUMN_WIDTH,
  HTML_RENDER_FULLSCREEN_PARAM,
  htmlRenderFileName,
  htmlRenderFrameHeight,
  type HtmlRenderReference,
} from "@t3tools/shared/htmlRender";
import { T, useGT, Var } from "gt-react";
import { Maximize2Icon, Minimize2Icon, MinusIcon, PlusIcon } from "lucide-react";
import { useEffect, useRef, useState, type FocusEvent, type ToggleEvent } from "react";

import { useLongLivedAssetUrl } from "~/assets/longLivedAssetUrls";
import { cn } from "~/lib/utils";
import { useNativeTitlebarHeight } from "~/lib/windowControlsOverlay";
import { textDirection } from "~/textDirection";

import { HtmlRenderDocument } from "../files/BrowserDocumentFrame";
import { Button } from "../ui/button";
import { PortalContainerContext, usePortalContainer } from "../ui/portal-container";
import { observeResize } from "~/lib/observeResize";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const MAX_MEASURED_CONTENT_HEIGHTS = 200;

const fullscreenSupported =
  typeof HTMLElement !== "undefined" && "popover" in HTMLElement.prototype;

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

export function HtmlRenderFrame(props: {
  readonly environmentId: EnvironmentId;
  readonly htmlRender: HtmlRenderReference;
  readonly threadRef: ScopedThreadRef | undefined;
  readonly onFullscreenChange?: (fullscreen: boolean) => void;
}) {
  const gt = useGT();
  const { attachmentId, title } = props.htmlRender;
  const nativeTitlebarHeight = useNativeTitlebarHeight();
  const portalContainer = usePortalContainer();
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
    // Full screen reuses this document, so it loads with the server's Escape bridge.
    const url = new URL(assetUrl.url, window.location.href);
    url.searchParams.set(HTML_RENDER_FULLSCREEN_PARAM, "");
    setSrc(url.href);
  }
  const failed = src === null && assetUrl._tag === "Failure";

  const [expanded, setExpanded] = useState(false);
  const [box, setBox] = useState<HTMLDivElement | null>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [zoom, setZoom] = useState(1);
  const { onFullscreenChange } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds the parent's fullscreen pin while expanded and releases it on collapse or unmount
  useEffect(() => {
    if (!expanded) return;
    onFullscreenChange?.(true);
    return () => onFullscreenChange?.(false);
  }, [expanded, onFullscreenChange]);
  // The box is in the top layer exactly while the header is mounted, so every way out closes the popover.
  const attachFullscreenChrome = (chrome: HTMLDivElement) => {
    const parent = chrome.parentElement;
    if (parent === null) return;
    if (!parent.matches(":popover-open")) parent.showPopover();
    frameRef.current?.focus();
    return () => {
      if (parent.matches(":popover-open")) parent.hidePopover();
    };
  };
  // Light dismiss (Escape) closes the popover without React.
  const onBoxToggle = (event: ToggleEvent<HTMLDivElement>) => {
    if (event.newState === "closed") setExpanded(false);
  };
  const onBoxBlur = (event: FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget;
    // Hiding the popover hands focus back to the opener; only a blur while open means the reader left.
    if (
      expanded &&
      event.currentTarget.matches(":popover-open") &&
      next instanceof Node &&
      !event.currentTarget.contains(next)
    ) {
      setExpanded(false);
    }
  };

  return (
    <div ref={observeBox} className="group/html-render relative" style={{ height }}>
      {src !== null ? (
        <>
          <div
            ref={setBox}
            // Promote the frame's own parent: moving an iframe reloads its page and drops what the reader entered.
            {...(fullscreenSupported
              ? { popover: "auto" as const, onToggle: onBoxToggle, onBlur: onBoxBlur }
              : {})}
            {...(expanded
              ? {
                  role: "dialog",
                  "aria-modal": true,
                  "aria-label": gt`Expanded ${{ title }} preview`,
                  tabIndex: -1,
                }
              : {})}
            className={cn(
              "relative size-full overflow-hidden outline-none",
              expanded
                ? "fixed inset-0 m-0 flex h-dvh max-h-none w-dvw max-w-none flex-col border-0 bg-background p-0"
                : "block! static! m-0 border-0 bg-transparent p-0 text-inherit",
            )}
            // Keep the header clear of the native window controls.
            style={expanded ? { paddingTop: nativeTitlebarHeight } : undefined}
          >
            {expanded ? (
              <div
                ref={attachFullscreenChrome}
                className="flex h-10 shrink-0 items-center justify-between gap-3 border-border border-b px-3 text-sm"
              >
                <span className="truncate" dir={textDirection(title)}>
                  {title}
                </span>
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    aria-label={gt`Zoom out`}
                    size="icon-sm"
                    variant="ghost"
                    disabled={zoom === 0.5}
                    onClick={() => setZoom((value) => value - 0.25)}
                  >
                    <MinusIcon />
                  </Button>
                  <Button
                    aria-label={gt`Reset zoom`}
                    size="sm"
                    variant="ghost"
                    onClick={() => setZoom(1)}
                  >
                    {Math.round(zoom * 100)}%
                  </Button>
                  <Button
                    aria-label={gt`Zoom in`}
                    size="icon-sm"
                    variant="ghost"
                    disabled={zoom === 2}
                    onClick={() => setZoom((value) => value + 0.25)}
                  >
                    <PlusIcon />
                  </Button>
                  <Button
                    aria-label={gt`Exit full screen`}
                    size="icon-sm"
                    variant="ghost"
                    onClick={() => setExpanded(false)}
                  >
                    <Minimize2Icon className="size-4" />
                  </Button>
                </div>
              </div>
            ) : null}
            {/* 1144px is the widest the server measures a page; pages are written for the reply column and stretch badly beyond it. */}
            <div className={expanded ? "mx-auto min-h-0 w-[min(92vw,1176px)] flex-1" : "size-full"}>
              {/* Zoom divides the page's layout size, so the page reflows to fill the view at every level. */}
              <div className="size-full" style={expanded ? { zoom } : undefined}>
                {/* The page's image viewer must open inside the top layer, above full screen. */}
                <PortalContainerContext value={expanded && box !== null ? box : portalContainer}>
                  <HtmlRenderDocument
                    frameRef={frameRef}
                    src={src}
                    title={title}
                    threadRef={props.threadRef}
                    className="block size-full outline-none"
                    containScroll
                    // Full screen heights skip the inline row, so the timeline does not jump, and
                    // skip its loop detection, which would otherwise hold a full screen height.
                    {...(expanded
                      ? {}
                      : {
                          onContentHeight: (reported: number) => {
                            rememberContentHeight(attachmentId, reported);
                            setContentHeight(reported);
                          },
                        })}
                    {...(expanded ? { onUnhandledEscape: () => setExpanded(false) } : {})}
                    // Closing the page's image viewer must not release the pin full screen still holds.
                    onFullscreenChange={(fullscreen) =>
                      onFullscreenChange?.(expanded || fullscreen)
                    }
                  />
                </PortalContainerContext>
              </div>
            </div>
          </div>
          {fullscreenSupported ? (
            <div className="absolute end-2 top-2 flex gap-1 opacity-0 transition-opacity duration-150 focus-within:opacity-100 group-hover/html-render:opacity-100 pointer-coarse:opacity-100">
              <SharedTooltipTrigger
                render={
                  <Button
                    aria-label={gt`Open full screen`}
                    size="icon-xs"
                    variant="glass"
                    onClick={() => {
                      setZoom(1);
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
