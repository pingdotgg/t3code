import { pageAttemptUrl } from "@t3tools/client-runtime/state/assets";
import type { AssetResource, EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import {
  HTML_RENDER_COLUMN_WIDTH,
  HTML_RENDER_FULLSCREEN_PARAM,
  htmlDocumentEndUrl,
  htmlRenderFileName,
  htmlRenderFitHeight,
  type HtmlRenderReference,
} from "@t3tools/shared/htmlRender";
import { T, useGT, Var } from "gt-react";
import { Maximize2Icon } from "lucide-react";
import { type ComponentProps, useEffect, useRef, useState } from "react";

import { useAssetUrlRefresh } from "~/assets/assetUrls";
import { useLongLivedAssetUrl } from "~/assets/longLivedAssetUrls";
import { useOpenAssetUrlState } from "~/assets/openAssetUrl";
import { useNewSessionWhileLoading } from "~/assets/newSession";
import { readEnvironmentSignalsHtmlDocuments } from "~/state/entities";

import { HtmlRenderDocument } from "../files/BrowserDocumentFrame";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { readRenderHeights, rememberRenderHeight, renderHeightKey } from "./htmlRenderHeights";
import { HtmlRenderDialog } from "./HtmlRenderDialog";
import { observeResize } from "~/lib/observeResize";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const MIN_URL_LIFE_MS = 5 * 60_000;

/**
 * A try's URL for a signed one, from a server whose pages tell when all of one has arrived. Without
 * that nothing shows that a page is unfinished, so it keeps its URL and is never tried again.
 */
const pageSrc = (environmentId: EnvironmentId, url: string, attempt: number) =>
  readEnvironmentSignalsHtmlDocuments(environmentId)
    ? pageAttemptUrl(htmlDocumentEndUrl(url), attempt)
    : url;

function fullscreenSrc(url: string) {
  const src = new URL(url, window.location.href);
  src.searchParams.set(HTML_RENDER_FULLSCREEN_PARAM, "");
  return src.href;
}

/** The full-screen page. One that a dropped connection left unfinished loads again afterwards. */
function ExpandedHtmlRender(
  props: Omit<ComponentProps<typeof HtmlRenderDialog>, "onComplete"> & {
    readonly environmentId: EnvironmentId;
    readonly resource: AssetResource;
    /** The try the dialog opened with, so that its own tries get URLs it has not loaded. */
    readonly attempt: number;
  },
) {
  const { environmentId, resource, attempt, ...dialog } = props;
  const { assetUrl, reconnects } = useOpenAssetUrlState(environmentId, resource);
  const [page, setPage] = useState({ src: props.src, reconnects });
  const [completeSrc, setCompleteSrc] = useState<string | null>(null);
  if (page.reconnects !== reconnects && page.src !== completeSrc && assetUrl._tag === "Success") {
    // The server signs the same URL again for a while, and the same URL would start no new load.
    setPage({
      src: fullscreenSrc(pageSrc(environmentId, assetUrl.url, attempt + reconnects)),
      reconnects,
    });
  }
  return (
    <HtmlRenderDialog {...dialog} src={page.src} onComplete={() => setCompleteSrc(page.src)} />
  );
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
  const [contentHeight, setContentHeight] = useState<number>();
  const [remembered] = useState(readRenderHeights);
  const height = htmlRenderFitHeight(
    props.htmlRender,
    width,
    contentHeight ?? remembered.get(renderHeightKey(props.environmentId, attachmentId, width)),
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
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<{ src: string; url: string; expiresAt: number } | null>(
    null,
  );
  const assetUrl = useLongLivedAssetUrl(loaded === null ? props.environmentId : null, resource);
  if (loaded === null && assetUrl._tag === "Success") {
    setLoaded({
      src: pageSrc(props.environmentId, assetUrl.url, attempt),
      url: assetUrl.url,
      expiresAt: assetUrl.expiresAt,
    });
  }
  // A ref keeps a thread's many pages from rendering again as each finishes.
  const complete = useRef(false);
  // A page that a dropped connection left unfinished loads again once the environment is back.
  const setLoading = useNewSessionWhileLoading(props.environmentId, () => {
    if (loaded === null || loaded.src === loaded.url || complete.current) return;
    setLoaded(null);
    setAttempt((value) => value + 1);
  });
  const src = loaded?.src ?? null;
  const failed = loaded === null && assetUrl._tag === "Failure";
  const refresh = useAssetUrlRefresh(props.environmentId, resource);
  const [expandedPage, setExpandedPage] = useState<{ src: string; attempt: number } | null>(null);
  const { onFullscreenChange } = props;
  // Tied to the viewer's lifetime: unmounting while expanded must still release
  // the timeline's follow pin, which a close handler alone never reaches.
  const expanded = expandedPage !== null;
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
          <HtmlRenderDocument
            key={src}
            src={src}
            title={title}
            threadRef={props.threadRef}
            className="block size-full"
            containScroll
            onComplete={() => {
              complete.current = true;
              setLoading(false);
            }}
            onContentHeight={(displayHeight, measured) => {
              // Older published pages only send a height.
              rememberRenderHeight(
                renderHeightKey(props.environmentId, attachmentId, measured.width ?? width),
                measured.height,
              );
              setContentHeight(displayHeight);
            }}
            onFullscreenChange={onFullscreenChange}
          />
          <div className="absolute end-2 top-2 flex gap-1 opacity-0 transition-opacity duration-150 focus-within:opacity-100 group-hover/html-render:opacity-100 pointer-coarse:opacity-100">
            <SharedTooltipTrigger
              render={
                <Button
                  aria-label={gt`Open full screen`}
                  size="icon-xs"
                  variant="glass"
                  onClick={async () => {
                    const url =
                      loaded !== null && loaded.expiresAt - Date.now() > MIN_URL_LIFE_MS
                        ? loaded.url
                        : await refresh().catch(() => null);
                    if (url !== null) {
                      setExpandedPage({
                        src: fullscreenSrc(pageSrc(props.environmentId, url, attempt)),
                        attempt,
                      });
                    } else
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
        </>
      ) : failed ? (
        <p className="flex size-full items-center justify-center text-muted-foreground text-xs">
          <T>
            Unable to load <Var>{title}</Var>
          </T>
        </p>
      ) : null}
      {/* Outside the frame's branch, which goes away while a new try gets its URL. */}
      {expandedPage !== null ? (
        <ExpandedHtmlRender
          environmentId={props.environmentId}
          resource={resource}
          src={expandedPage.src}
          attempt={expandedPage.attempt}
          htmlRender={props.htmlRender}
          threadRef={props.threadRef}
          onClose={() => setExpandedPage(null)}
        />
      ) : null}
    </div>
  );
}
