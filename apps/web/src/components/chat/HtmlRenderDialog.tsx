import type { AssetResource, EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import {
  HTML_RENDER_COLUMN_WIDTH,
  htmlRenderFrameHeight,
  type HtmlRenderReference,
} from "@t3tools/shared/htmlRender";
import { T, useGT, Var } from "gt-react";
import { MinusIcon, PlusIcon, XIcon } from "lucide-react";
import { useRef, useState } from "react";

import { useLongLivedAssetUrl } from "~/assets/longLivedAssetUrls";
import { observeResize } from "~/lib/observeResize";

import { BrowserDocumentFrame, HtmlRenderDocument } from "../files/BrowserDocumentFrame";
import { Button } from "../ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";

/** Shows an HTML file from the environment, such as one a chat link points to, full screen. */
export function HtmlFileDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly resource: AssetResource;
  readonly title: string;
  readonly threadRef?: ScopedThreadRef | undefined;
  readonly onClose: () => void;
}) {
  const assetUrl = useLongLivedAssetUrl(props.environmentId, props.resource);
  // The frame keeps the first URL it loads, so later mints do not reload the page.
  const [src, setSrc] = useState<string | null>(null);
  if (src === null && assetUrl._tag === "Success") setSrc(assetUrl.url);
  if (src === null) {
    return assetUrl._tag === "Failure" ? (
      <HtmlDialogShell title={props.title} onClose={props.onClose}>
        <p className="flex h-40 items-center justify-center rounded-lg bg-background text-muted-foreground text-xs">
          <T>
            Unable to load <Var>{props.title}</Var>
          </T>
        </p>
      </HtmlDialogShell>
    ) : null;
  }
  return (
    <HtmlRenderDialog
      src={src}
      title={props.title}
      threadRef={props.threadRef}
      onClose={props.onClose}
    />
  );
}

function HtmlDialogShell(props: {
  readonly title: string;
  readonly initialFocus?: React.RefObject<HTMLIFrameElement | null> | undefined;
  readonly onClose: () => void;
  readonly children: React.ReactNode;
}) {
  const gt = useGT();
  const { title } = props;
  return (
    <Dialog open onOpenChange={(open) => !open && props.onClose()}>
      <DialogPopup
        variant="media"
        showCloseButton={false}
        bottomStickOnMobile={false}
        className="row-start-1"
        initialFocus={props.initialFocus}
      >
        <DialogTitle className="sr-only">{gt`Expanded ${{ title }} preview`}</DialogTitle>
        {/* 1144px is the widest the server measures a page; pages are written for the reply column and stretch badly beyond it. */}
        <div className="relative w-[min(92vw,1176px)]">
          <Button
            aria-label={gt`Close`}
            size="icon-xs"
            variant="media-close"
            className="absolute right-0 -top-10 z-20"
            onClick={props.onClose}
          >
            <XIcon />
          </Button>
          {props.children}
        </div>
      </DialogPopup>
    </Dialog>
  );
}

/**
 * Without `htmlRender` the page is a plain HTML file: it scrolls inside a frame as tall as the
 * dialog, since only html_render pages report their height.
 */
export function HtmlRenderDialog(props: {
  readonly src: string;
  readonly htmlRender?: HtmlRenderReference | undefined;
  readonly title?: string | undefined;
  readonly threadRef?: ScopedThreadRef | undefined;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { htmlRender } = props;
  const title = htmlRender?.title ?? props.title ?? "HTML";
  const [zoom, setZoom] = useState(1);
  const previewRef = useRef<HTMLIFrameElement>(null);
  const [width, setWidth] = useState(HTML_RENDER_COLUMN_WIDTH);
  const [boxHeight, setBoxHeight] = useState<number>();
  // A callback ref, since the popup can mount after this component's first commit.
  const measureBox = (box: HTMLDivElement) => {
    setWidth(box.clientWidth);
    setBoxHeight(box.clientHeight);
    return observeResize(box, ([entry]) => {
      // Rounded like clientWidth, so the two writes agree at fractional widths.
      if (entry) {
        setWidth(Math.round(entry.contentRect.width));
        setBoxHeight(Math.round(entry.contentRect.height));
      }
    });
  };
  const [contentHeight, setContentHeight] = useState<number>();
  // Zoom divides the page's layout width, so the page reflows to fill the card
  // at every level, and the frame is as tall as the page so only the card scrolls.
  const height =
    htmlRender === undefined
      ? boxHeight === undefined
        ? undefined
        : boxHeight / zoom
      : htmlRenderFrameHeight(htmlRender, width / zoom, contentHeight);
  return (
    <HtmlDialogShell
      title={title}
      initialFocus={htmlRender === undefined ? undefined : previewRef}
      onClose={props.onClose}
    >
      {htmlRender === undefined ? (
        <div className="h-[min(86vh,calc(100vh-160px))] overflow-hidden rounded-lg bg-background shadow-2xl ring-1 ring-border/70">
          <div ref={measureBox} className="size-full">
            <div className="flex flex-col" style={{ zoom, height }}>
              <BrowserDocumentFrame
                src={props.src}
                title={title}
                pdf={false}
                threadRef={props.threadRef}
              />
            </div>
          </div>
        </div>
      ) : (
        <div className="max-h-[min(86vh,calc(100vh-160px))] overflow-y-auto overscroll-contain rounded-lg bg-background p-4 shadow-2xl ring-1 ring-border/70">
          <div ref={measureBox}>
            <div style={{ zoom, height }}>
              <HtmlRenderDocument
                frameRef={previewRef}
                src={props.src}
                title={title}
                threadRef={props.threadRef}
                className="block size-full outline-none"
                onContentHeight={setContentHeight}
                onUnhandledEscape={props.onClose}
              />
            </div>
          </div>
        </div>
      )}
      <div className="mt-2 flex min-w-0 items-center justify-center gap-3 text-xs text-white/80">
        <span className="truncate">{title}</span>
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
    </HtmlDialogShell>
  );
}
