import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  clampHtmlRenderFitHeight,
  HTML_RENDER_COLUMN_WIDTH,
  HTML_RENDER_FULLSCREEN_PARAM,
  HTML_RENDER_MAX_FIT_HEIGHT,
  HTML_RENDER_SELECTION_PARAM,
  htmlRenderFileName,
  htmlRenderFitHeight,
  type HtmlRenderReference,
} from "@t3tools/shared/htmlRender";
import { T, useGT, Var } from "gt-react";
import { Maximize2Icon, MinusIcon, PlusIcon, XIcon } from "lucide-react";
import {
  useEffect,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type SyntheticEvent,
  type ToggleEvent,
} from "react";

import { useLongLivedAssetUrl } from "~/assets/longLivedAssetUrls";
import { useOpenAssetUrlState } from "~/assets/openAssetUrl";
import { cn } from "~/lib/utils";
import { useNativeTitlebarHeight } from "~/lib/windowControlsOverlay";
import { textDirection } from "~/textDirection";

import { HtmlRenderDocument } from "../files/BrowserDocumentFrame";
import { Button } from "../ui/button";
import { PortalContainerContext, usePortalContainer } from "../ui/portal-container";
import { readRenderHeights, rememberRenderHeight, renderHeightKey } from "./htmlRenderHeights";
import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import { observeResize } from "~/lib/observeResize";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const popoverSupported = typeof HTMLElement !== "undefined" && "popover" in HTMLElement.prototype;
// Browsers without the Popover API (Safari 16.4, Firefox 114) use a modal dialog for the top layer. A
// fixed box would stay inside the timeline there, since it is a size container.
const FullscreenBox = popoverSupported ? "div" : "dialog";

/** Full screen shows the same document, so it loads with the server's Escape bridge from the start. */
function previewSrc(url: string) {
  const src = new URL(url, window.location.href);
  src.searchParams.set(HTML_RENDER_SELECTION_PARAM, "");
  src.searchParams.set(HTML_RENDER_FULLSCREEN_PARAM, "");
  return src.href;
}

export function HtmlRenderFrame(props: {
  readonly onAskInSideChat?: ((text: string) => boolean) | undefined;
  readonly onCite?:
    | ((text: string, sourceAnchor?: AssistantCitationSourceAnchor) => boolean)
    | undefined;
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
  const [contentHeight, setContentHeight] = useState<number>();
  const [remembered] = useState(readRenderHeights);
  const knownHeight =
    contentHeight ?? remembered.get(renderHeightKey(props.environmentId, attachmentId, width));
  const height = htmlRenderFitHeight(props.htmlRender, width, knownHeight);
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
    setSrc(previewSrc(assetUrl.url));
  }
  const failed = src === null && assetUrl._tag === "Failure";

  const [expanded, setExpanded] = useState(false);
  const [completeSrc, setCompleteSrc] = useState<string | null>(null);
  const unfinished = src !== null && src !== completeSrc;
  const open = useOpenAssetUrlState(unfinished ? props.environmentId : null, resource);
  const [loadedReconnects, setLoadedReconnects] = useState(0);
  // Full screen loads a page again when a dropped connection left it unfinished. A finished page
  // stays, since loading it again would drop what the reader entered.
  if (
    expanded &&
    unfinished &&
    open.reconnects !== loadedReconnects &&
    open.assetUrl._tag === "Success"
  ) {
    setLoadedReconnects(open.reconnects);
    setSrc(previewSrc(open.assetUrl.url));
  }
  const [box, setBox] = useState<HTMLDivElement | HTMLDialogElement | null>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const pressedBackdrop = useRef(false);
  const [zoom, setZoom] = useState(1);
  const [cardWidth, setCardWidth] = useState(HTML_RENDER_COLUMN_WIDTH);
  const measureCard = (card: HTMLDivElement) => {
    setCardWidth(card.clientWidth);
    return observeResize(card, ([entry]) => {
      if (entry) setCardWidth(Math.round(entry.contentRect.width));
    });
  };
  // The card fits the page's inline height; a taller page scrolls itself inside the card.
  const expandedHeight = htmlRenderFitHeight(props.htmlRender, cardWidth / zoom, knownHeight);
  const { onFullscreenChange } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds the parent's fullscreen pin while expanded and releases it on collapse or unmount
  useEffect(() => {
    if (!expanded) return;
    onFullscreenChange?.(true);
    return () => onFullscreenChange?.(false);
  }, [expanded, onFullscreenChange]);
  // The box is in the top layer exactly while the close button is mounted, so every way out closes it.
  const attachFullscreenChrome = () => {
    if (box === null) return;
    if ("showModal" in box) {
      if (!box.open) box.showModal();
    } else if (!box.matches(":popover-open")) box.showPopover();
    frameRef.current?.focus();
    return () => {
      if ("showModal" in box) box.close();
      else if (box.matches(":popover-open")) box.hidePopover();
    };
  };
  // Light dismiss (Escape) closes the popover without React.
  const onBoxToggle = (event: ToggleEvent<HTMLElement>) => {
    if (event.newState === "closed") setExpanded(false);
  };
  // Escape closes the dialog without React. StrictMode reopens it before its first close event arrives.
  const onBoxClose = (event: SyntheticEvent<HTMLElement>) => {
    if (!event.currentTarget.matches("[open]")) setExpanded(false);
  };
  // A modal keeps Tab inside: leaving the box by keyboard would otherwise close full screen.
  const onBoxKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const active = event.currentTarget.ownerDocument.activeElement;
    // The page's image viewer is a modal inside the box and keeps Tab to itself.
    if (event.key !== "Tab" || active?.closest('[role="dialog"]') !== event.currentTarget) return;
    const stops = [
      ...event.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled), iframe"),
    ];
    const first = stops[0];
    const last = stops.at(-1);
    const wrapTo = event.shiftKey
      ? active === first
        ? last
        : null
      : active === last
        ? first
        : null;
    if (!wrapTo) return;
    event.preventDefault();
    wrapTo.focus();
  };
  const onBoxBlur = (event: FocusEvent<HTMLElement>) => {
    const next = event.relatedTarget;
    // Hiding the popover hands focus back to the opener; only a blur while open means the reader left.
    if (
      expanded &&
      event.currentTarget.matches(":popover-open") &&
      // Not `instanceof Node`: a thread pop-out's own nodes belong to its window.
      next !== null &&
      !event.currentTarget.contains(next)
    ) {
      setExpanded(false);
    }
  };

  return (
    <div ref={observeBox} className="group/html-render relative" style={{ height }}>
      {src !== null ? (
        <>
          <FullscreenBox
            ref={setBox}
            // Promote the frame's own parent: moving an iframe reloads its page and drops what the reader entered.
            {...(popoverSupported
              ? {
                  popover: expanded ? ("auto" as const) : undefined,
                  onToggle: onBoxToggle,
                  onBlur: onBoxBlur,
                }
              : // Without a role, every inline page would read as a dialog.
                { role: "presentation", onClose: onBoxClose })}
            {...(expanded
              ? {
                  role: "dialog",
                  "aria-modal": true,
                  "aria-label": gt`Expanded ${{ title }} preview`,
                  // HTML does not allow tabindex on a <dialog>.
                  tabIndex: popoverSupported ? -1 : undefined,
                  onKeyDown: onBoxKeyDown,
                  onPointerDown: (event: PointerEvent<HTMLElement>) => {
                    pressedBackdrop.current = event.target === event.currentTarget;
                  },
                  // A drag from the card to the backdrop also clicks the box.
                  onClick: (event: MouseEvent<HTMLElement>) => {
                    if (pressedBackdrop.current && event.target === event.currentTarget) {
                      setExpanded(false);
                    }
                  },
                }
              : {})}
            className={cn(
              "outline-none",
              expanded
                ? "fixed inset-0 z-[60] m-0 grid size-full max-h-none max-w-none place-items-center border-0 bg-black/75 px-4 pb-6 [-webkit-app-region:no-drag]"
                : "block! static! m-0 size-full border-0 bg-transparent p-0 text-inherit",
            )}
            // Keep the close button clear of the native window controls, as media dialogs do.
            style={
              expanded ? { paddingTop: `calc(${nativeTitlebarHeight}px + 1.5rem)` } : undefined
            }
          >
            {/* 1144px is the widest the server measures a page; pages are written for the reply column and stretch badly beyond it. */}
            <div className={expanded ? "relative w-[min(92vw,1176px)]" : "size-full"}>
              {expanded ? (
                <Button
                  ref={attachFullscreenChrome}
                  aria-label={gt`Close`}
                  size="icon-xs"
                  variant="media-close"
                  className="absolute right-0 -top-10 z-20"
                  onClick={() => setExpanded(false)}
                >
                  <XIcon />
                </Button>
              ) : null}
              <div
                className={
                  expanded
                    ? "rounded-lg bg-background p-4 shadow-2xl ring-1 ring-border/70"
                    : "size-full"
                }
              >
                {/* Past the card's limit the page scrolls itself, so its own navigation still reaches a section. */}
                <div
                  ref={expanded ? measureCard : undefined}
                  className="size-full"
                  style={
                    expanded
                      ? {
                          height: `min(${expandedHeight * zoom}px, min(86vh, 100vh - 160px) - 2rem)`,
                        }
                      : undefined
                  }
                >
                  {/* Zoom divides the page's layout width, so the page reflows to fill the card at every level. */}
                  <div className="relative size-full" style={expanded ? { zoom } : undefined}>
                    {/* The page's image viewer must open inside the top layer, above full screen. */}
                    <PortalContainerContext
                      value={expanded && box !== null ? box : portalContainer}
                    >
                      <HtmlRenderDocument
                        key={src}
                        frameRef={frameRef}
                        src={src}
                        title={title}
                        threadRef={props.threadRef}
                        onAskInSideChat={props.onAskInSideChat}
                        onCite={props.onCite}
                        className="block size-full outline-none"
                        containScroll
                        awaitingHeight={!expanded && knownHeight === undefined}
                        onComplete={() => setCompleteSrc(src)}
                        // Full screen heights skip the inline row, so the timeline does not jump, and
                        // skip its loop detection, which would otherwise hold a full screen height.
                        // On exit, the document hands over the last one if the width is the same.
                        {...(expanded
                          ? {}
                          : {
                              onContentHeight: (displayHeight, measured) => {
                                // A held page asks for more than it gets, so its height would reopen it taller.
                                const held =
                                  displayHeight < clampHtmlRenderFitHeight(measured.height);
                                // Older published pages only send a height.
                                rememberRenderHeight(
                                  renderHeightKey(
                                    props.environmentId,
                                    attachmentId,
                                    measured.width ?? width,
                                  ),
                                  held ? HTML_RENDER_MAX_FIT_HEIGHT : measured.height,
                                );
                                setContentHeight(displayHeight);
                              },
                            })}
                        {...(expanded
                          ? {
                              onSelectionHandled: () => setExpanded(false),
                              onUnhandledEscape: () => setExpanded(false),
                            }
                          : {})}
                        // Closing the page's image viewer must not release the pin full screen still holds.
                        onFullscreenChange={(fullscreen) =>
                          onFullscreenChange?.(expanded || fullscreen)
                        }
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
                      onClick={() => setZoom((value) => value - 0.25)}
                    >
                      <MinusIcon />
                    </Button>
                    <Button
                      aria-label={gt`Reset zoom`}
                      size="sm"
                      variant="overlay"
                      onClick={() => setZoom(1)}
                    >
                      {Math.round(zoom * 100)}%
                    </Button>
                    <Button
                      aria-label={gt`Zoom in`}
                      size="icon-sm"
                      variant="overlay"
                      disabled={zoom === 2}
                      onClick={() => setZoom((value) => value + 0.25)}
                    >
                      <PlusIcon />
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>
          </FullscreenBox>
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
