import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  HTML_RENDER_COLUMN_WIDTH,
  htmlRenderFileName,
  htmlRenderFitHeight,
} from "@t3tools/shared/htmlRender";
import { T, useGT, Var } from "gt-react";
import { Maximize2Icon, MinusIcon, PlusIcon } from "lucide-react";
import { useRef, useState } from "react";

import { useAssetUrlRefresh } from "~/assets/assetUrls";
import { useOpenAssetUrlState } from "~/assets/openAssetUrl";
import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import { observeResize } from "~/lib/observeResize";
import {
  type HtmlRenderSurface,
  selectActiveRightPanelSurface,
  useRightPanelStore,
} from "~/rightPanelStore";
import { textDirection } from "~/textDirection";

import { HtmlRenderDocument } from "../files/BrowserDocumentFrame";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { ExpandedHtmlRender, htmlRenderPreviewSrc } from "./HtmlRenderFrame";

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 2;
const ZOOM_STEP = 0.25;

export function HtmlRenderPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly surface: HtmlRenderSurface;
  readonly threadRef: ScopedThreadRef;
  readonly onCite?:
    | ((text: string, sourceAnchor?: AssistantCitationSourceAnchor) => boolean)
    | undefined;
  readonly onAskInSideChat?: ((text: string) => boolean) | undefined;
}) {
  const gt = useGT();
  const { htmlRender } = props.surface;
  const { attachmentId, title } = htmlRender;
  const [zoom, setZoom] = useState(1);
  const [width, setWidth] = useState(HTML_RENDER_COLUMN_WIDTH);
  const [contentHeight, setContentHeight] = useState<number>();
  const [page, setPage] = useState<{ src: string; reconnects: number } | null>(null);
  const [completeSrc, setCompleteSrc] = useState<string | null>(null);
  const [expandedSrc, setExpandedSrc] = useState<string | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const fullscreenRequestRef = useRef(0);
  const resource = {
    _tag: "attachment" as const,
    attachmentId,
    fileName: htmlRenderFileName(title),
    mimeType: "text/html",
    disposition: "inline" as const,
  };
  const { assetUrl, reconnects } = useOpenAssetUrlState(props.environmentId, resource);
  const refresh = useAssetUrlRefresh(props.environmentId, resource);
  if (assetUrl._tag === "Success") {
    const nextSrc = htmlRenderPreviewSrc(assetUrl.url, false);
    if (page === null) {
      setPage({ src: nextSrc, reconnects });
    } else if (page.reconnects !== reconnects && page.src !== completeSrc) {
      setPage({ src: nextSrc, reconnects });
    }
  }
  const measureBox = (box: HTMLDivElement) => {
    if (box.clientWidth > 0) setWidth(box.clientWidth);
    return observeResize(box, ([entry]) => {
      if (entry && entry.contentRect.width > 0) setWidth(Math.round(entry.contentRect.width));
    });
  };
  const height = htmlRenderFitHeight(htmlRender, width / zoom, contentHeight);
  const failed = page === null && assetUrl._tag === "Failure";

  return (
    <div ref={panelRef} className="flex min-h-0 flex-1 flex-col bg-background">
      <div
        className="flex h-10 min-h-10 shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-background px-2 text-xs text-muted-foreground in-data-[preview-panel-mode=inline]:mb-1 in-data-[preview-panel-mode=inline]:h-9 in-data-[preview-panel-mode=inline]:min-h-9 in-data-[preview-panel-mode=inline]:border-b-transparent"
        data-surface-subheader
      >
        <span
          className="min-w-0 truncate px-1 font-medium text-foreground"
          dir={textDirection(title)}
        >
          {title}
        </span>
        <div className="flex shrink-0 items-center gap-0.5">
          <SharedTooltipTrigger
            render={
              <Button
                aria-label={gt`Zoom out`}
                size="icon-xs"
                variant="ghost"
                disabled={zoom <= MIN_ZOOM}
                onClick={() => setZoom((value) => Math.max(MIN_ZOOM, value - ZOOM_STEP))}
              />
            }
            label={gt`Zoom out`}
            side="bottom"
          >
            <MinusIcon />
          </SharedTooltipTrigger>
          <SharedTooltipTrigger
            render={
              <Button
                aria-label={gt`Reset zoom`}
                size="xs"
                variant="ghost"
                onClick={() => setZoom(1)}
              />
            }
            label={gt`Reset zoom`}
            side="bottom"
          >
            <span className="tabular-nums">{Math.round(zoom * 100)}%</span>
          </SharedTooltipTrigger>
          <SharedTooltipTrigger
            render={
              <Button
                aria-label={gt`Zoom in`}
                size="icon-xs"
                variant="ghost"
                disabled={zoom >= MAX_ZOOM}
                onClick={() => setZoom((value) => Math.min(MAX_ZOOM, value + ZOOM_STEP))}
              />
            }
            label={gt`Zoom in`}
            side="bottom"
          >
            <PlusIcon />
          </SharedTooltipTrigger>
          <SharedTooltipTrigger
            render={
              <Button
                aria-label={gt`Open full screen`}
                size="icon-xs"
                variant="ghost"
                onClick={async () => {
                  const requestId = (fullscreenRequestRef.current += 1);
                  const storeAtStart = useRightPanelStore.getState();
                  const userActionRevision = storeAtStart.getUserActionRevision(props.threadRef);
                  const storeSelectedAtStart =
                    selectActiveRightPanelSurface(storeAtStart.byThreadKey, props.threadRef)?.id ===
                    props.surface.id;
                  const url = await refresh().catch(() => null);
                  const panel = panelRef.current;
                  const currentStore = useRightPanelStore.getState();
                  if (
                    fullscreenRequestRef.current !== requestId ||
                    !panel?.isConnected ||
                    panel.closest("[inert]") !== null ||
                    currentStore.getUserActionRevision(props.threadRef) !== userActionRevision ||
                    (storeSelectedAtStart &&
                      selectActiveRightPanelSurface(currentStore.byThreadKey, props.threadRef)
                        ?.id !== props.surface.id)
                  ) {
                    return;
                  }
                  if (url !== null) {
                    setExpandedSrc(htmlRenderPreviewSrc(url, true));
                  } else {
                    toastManager.add({
                      type: "error",
                      title: gt`Page unavailable`,
                      description: gt`Reconnect to the environment and try again.`,
                    });
                  }
                }}
              />
            }
            label={gt`Open full screen`}
            side="bottom"
          >
            <Maximize2Icon />
          </SharedTooltipTrigger>
        </div>
      </div>
      {page !== null ? (
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain scrollbar-gutter-stable p-3">
          <div ref={measureBox}>
            <div className="relative" style={{ zoom, height }}>
              <HtmlRenderDocument
                key={page.src}
                src={page.src}
                title={title}
                threadRef={props.threadRef}
                className="block size-full"
                awaitingHeight={contentHeight === undefined}
                onContentHeight={(displayHeight) => setContentHeight(displayHeight)}
                onComplete={() => setCompleteSrc(page.src)}
                onCite={props.onCite}
                onAskInSideChat={props.onAskInSideChat}
              />
            </div>
          </div>
        </div>
      ) : failed ? (
        <div className="flex min-h-0 flex-1 items-center justify-center px-6 text-center text-muted-foreground text-xs">
          <p>
            <T>
              Unable to load <Var>{title}</Var>
            </T>
          </p>
        </div>
      ) : (
        <div
          role="status"
          aria-label={gt`Loading page`}
          className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground"
        >
          <Spinner size="lg" />
        </div>
      )}
      {expandedSrc !== null ? (
        <ExpandedHtmlRender
          environmentId={props.environmentId}
          resource={resource}
          src={expandedSrc}
          htmlRender={htmlRender}
          messageId={props.surface.messageId}
          threadRef={props.threadRef}
          hideOpenInRightPanel
          onAskInSideChat={props.onAskInSideChat}
          onCite={props.onCite}
          onClose={() => setExpandedSrc(null)}
        />
      ) : null}
    </div>
  );
}
