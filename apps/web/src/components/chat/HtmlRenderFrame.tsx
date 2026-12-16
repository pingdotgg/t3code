import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import {
  HTML_RENDER_COLUMN_WIDTH,
  HTML_RENDER_FULLSCREEN_PARAM,
  htmlRenderFileName,
  htmlRenderFrameHeight,
  type HtmlRenderReference,
  type HtmlRenderScrollIntoView,
} from "@t3tools/shared/htmlRender";
import { T, useGT, Var } from "gt-react";
import { Maximize2Icon, MinusIcon, PlusIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useLongLivedAssetUrl } from "~/assets/longLivedAssetUrls";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { useNativeTitlebarHeight } from "~/lib/windowControlsOverlay";
import { textDirection } from "~/textDirection";

import { HtmlRenderDocument } from "../files/BrowserDocumentFrame";
import { Button } from "../ui/button";
import { PortalContainerContext, usePortalContainer } from "../ui/portal-container";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const MAX_MEASURED_CONTENT_HEIGHTS = 200;

const popoverSupported = typeof HTMLElement !== "undefined" && "popover" in HTMLElement.prototype;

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

/**
 * One document serves the inline frame and full screen. Its elements keep their place in the
 * DOM, because a moved or second iframe is a newly loaded page: full screen restyles them in the
 * top layer, which also escapes the timeline's containment.
 */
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
  // Full screen keeps the height the inline page had, so the row does not move under it.
  const [expandedView, setExpandedView] = useState<{
    readonly zoom: number;
    readonly inlineContentHeight: number | undefined;
  } | null>(null);
  const expanded = expandedView !== null;
  const zoom = expandedView?.zoom ?? 1;
  const [expandedWidth, setExpandedWidth] = useState(HTML_RENDER_COLUMN_WIDTH);
  const measureExpanded = (box: HTMLDivElement) => {
    setExpandedWidth(box.clientWidth);
    return observeResize(box, ([entry]) => {
      // Rounded like clientWidth, so the two writes agree at fractional widths.
      if (entry) setExpandedWidth(Math.round(entry.contentRect.width));
    });
  };
  const height = htmlRenderFrameHeight(
    props.htmlRender,
    width,
    expanded ? expandedView.inlineContentHeight : contentHeight,
  );
  // Zoom divides the page's layout width, so the page reflows to fill the card
  // at every level, and the frame is as tall as the page so only the card scrolls.
  const expandedHeight = htmlRenderFrameHeight(
    props.htmlRender,
    expandedWidth / zoom,
    contentHeight,
  );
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
    // The server adds the Escape bridge for this parameter, and full screen needs it in the page.
    const url = new URL(assetUrl.url, window.location.href);
    url.searchParams.set(HTML_RENDER_FULLSCREEN_PARAM, "");
    setSrc(url.href);
  }
  const failed = src === null && assetUrl._tag === "Failure";
  const { onFullscreenChange } = props;
  // Tied to the viewer's lifetime: unmounting while expanded must still release
  // the timeline's follow pin, which a close handler alone never reaches.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds the parent's fullscreen pin while expanded and releases it on collapse or unmount
  useEffect(() => {
    if (!expanded) return;
    onFullscreenChange?.(true);
    return () => onFullscreenChange?.(false);
  }, [expanded, onFullscreenChange]);

  const [box, setBox] = useState<HTMLDivElement | null>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const openButtonRef = useRef<HTMLButtonElement>(null);
  const inheritedPortalContainer = usePortalContainer();
  const nativeTitlebarHeight = useNativeTitlebarHeight();
  // The latest height stays: the page reports again only if the inline width changes it.
  const collapse = () => setExpandedView(null);
  // The box is in the top layer exactly while the close button is mounted, so
  // every way out of full screen, an unmount included, also leaves the top layer.
  // The page's scrollIntoView is contained to its frame, which full screen fits to the page, so the
  // card around it is what has to scroll. A stand-in for the target lets the browser do it.
  const scrollCardTo = ({ options, ...rect }: HtmlRenderScrollIntoView) => {
    const frame = frameRef.current;
    if (frame === null) return;
    const target = frame.ownerDocument.createElement("div");
    Object.assign(target.style, {
      position: "absolute",
      top: `${rect.top}px`,
      left: `${rect.left}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
    });
    frame.after(target);
    target.scrollIntoView(options);
    target.remove();
  };
  const viewerRef = useRef<HTMLDivElement>(null);
  // A popover does not hold focus the way a modal dialog does, so Tab wraps at these.
  const wrapFocus = (to: "first" | "last") => () => {
    const buttons = viewerRef.current?.querySelectorAll<HTMLElement>("button:not(:disabled)");
    buttons?.[to === "first" ? 0 : buttons.length - 1]?.focus();
  };
  const attachExpanded = (button: HTMLButtonElement) => {
    const popover = popoverSupported ? button.closest<HTMLElement>("[popover]") : null;
    if (popover !== null && !popover.matches(":popover-open")) popover.showPopover();
    frameRef.current?.focus();
    return () => {
      if (popover?.matches(":popover-open")) popover.hidePopover();
      openButtonRef.current?.focus();
    };
  };

  return (
    <div ref={observeBox} className="group/html-render relative" style={{ height }}>
      {src !== null ? (
        <>
          <div
            ref={setBox}
            {...(popoverSupported ? { popover: "manual" as const } : {})}
            {...(expanded
              ? {
                  role: "dialog",
                  "aria-modal": true,
                  "aria-label": gt`Expanded ${{ title }} preview`,
                }
              : {})}
            className={cn(
              "m-0 overflow-visible border-0 text-inherit",
              expanded
                ? "fixed inset-0 z-[60] grid h-dvh max-h-none w-dvw max-w-none grid-rows-1 place-items-center bg-black/75 px-4 pb-6 [-webkit-app-region:no-drag]"
                : "static block size-full bg-transparent p-0",
            )}
            // Keep the close button clear of the native window controls.
            style={
              expanded ? { paddingTop: `calc(${nativeTitlebarHeight}px + 1.5rem)` } : undefined
            }
            onClick={(event) => {
              if (event.target === event.currentTarget) collapse();
            }}
            onMouseDown={(event) => {
              // A click on the title or the card's edge would drop focus to the body, where Escape reaches nothing.
              const target = event.target as Element;
              if (
                expanded &&
                target.closest('[role="dialog"]') === event.currentTarget &&
                target.closest("button, iframe") === null
              ) {
                event.preventDefault();
              }
            }}
            onKeyDown={(event) => {
              // A viewer the page opened above this one takes its own Escape.
              if (
                event.key !== "Escape" ||
                event.defaultPrevented ||
                (event.target as Element).closest('[role="dialog"]') !== event.currentTarget
              ) {
                return;
              }
              event.preventDefault();
              event.stopPropagation();
              collapse();
            }}
            onBlur={(event) => {
              const next = event.relatedTarget;
              if (next instanceof Node && !event.currentTarget.contains(next)) collapse();
            }}
          >
            {/* 1144px is the widest the server measures a page; pages are written for the reply column and stretch badly beyond it. */}
            {expanded ? (
              <span tabIndex={0} className="fixed size-0" onFocus={wrapFocus("last")} />
            ) : null}
            <div
              ref={viewerRef}
              className={expanded ? "relative w-[min(92vw,1176px)]" : "size-full"}
            >
              {expanded ? (
                <Button
                  ref={attachExpanded}
                  aria-label={gt`Close`}
                  size="icon-xs"
                  variant="media-close"
                  className="absolute right-0 -top-10 z-20"
                  onClick={collapse}
                >
                  <XIcon />
                </Button>
              ) : null}
              {/* Keep the measured width fixed when a page reflows just enough to toggle the scrollbar. */}
              <div
                className={
                  expanded
                    ? "max-h-[min(86vh,calc(100vh-160px))] scrollbar-gutter-stable overflow-y-auto overscroll-contain rounded-lg bg-background p-4 shadow-2xl ring-1 ring-border/70"
                    : "size-full"
                }
              >
                <div
                  ref={expanded ? measureExpanded : undefined}
                  className={expanded ? undefined : "size-full"}
                >
                  <div
                    className={expanded ? "relative" : "size-full"}
                    style={expanded ? { zoom, height: expandedHeight } : undefined}
                  >
                    <PortalContainerContext
                      value={expanded && box !== null ? box : inheritedPortalContainer}
                    >
                      <HtmlRenderDocument
                        frameRef={frameRef}
                        src={src}
                        title={title}
                        threadRef={props.threadRef}
                        className={cn("block size-full", expanded && "outline-none")}
                        containScroll
                        onContentHeight={(reported) => {
                          if (!expanded) rememberContentHeight(attachmentId, reported);
                          setContentHeight(reported);
                        }}
                        {...(expanded
                          ? { onUnhandledEscape: collapse, onScrollIntoView: scrollCardTo }
                          : {})}
                        // Expanded, this frame holds the row's pin itself; the image viewer closing must not release it.
                        onFullscreenChange={expanded ? undefined : onFullscreenChange}
                      />
                    </PortalContainerContext>
                  </div>
                </div>
              </div>
              {expanded ? (
                <div className="mt-2 flex min-w-0 items-center justify-center gap-3 text-xs text-white/80">
                  <span className="truncate" dir={textDirection(title)}>
                    {title}
                  </span>
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      aria-label={gt`Zoom out`}
                      size="icon-sm"
                      variant="overlay"
                      disabled={zoom === 0.5}
                      onClick={() => setExpandedView({ ...expandedView, zoom: zoom - 0.25 })}
                    >
                      <MinusIcon />
                    </Button>
                    <Button
                      aria-label={gt`Reset zoom`}
                      size="sm"
                      variant="overlay"
                      onClick={() => setExpandedView({ ...expandedView, zoom: 1 })}
                    >
                      {Math.round(zoom * 100)}%
                    </Button>
                    <Button
                      aria-label={gt`Zoom in`}
                      size="icon-sm"
                      variant="overlay"
                      disabled={zoom === 2}
                      onClick={() => setExpandedView({ ...expandedView, zoom: zoom + 0.25 })}
                    >
                      <PlusIcon />
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>
            {expanded ? (
              <span tabIndex={0} className="fixed size-0" onFocus={wrapFocus("first")} />
            ) : null}
          </div>
          <div className="absolute end-2 top-2 flex gap-1 opacity-0 transition-opacity duration-150 focus-within:opacity-100 group-hover/html-render:opacity-100 pointer-coarse:opacity-100">
            <SharedTooltipTrigger
              render={
                <Button
                  ref={openButtonRef}
                  aria-label={gt`Open full screen`}
                  size="icon-xs"
                  variant="glass"
                  onClick={() => setExpandedView({ zoom: 1, inlineContentHeight: contentHeight })}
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
