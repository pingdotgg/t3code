import { useAtomMount, useAtomSubscribe } from "@effect/atom-react";
import { pageAttemptUrl } from "@t3tools/client-runtime/state/assets";
import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  clampHtmlRenderFitHeight,
  HTML_RENDER_COLUMN_WIDTH,
  HTML_RENDER_FULLSCREEN_PARAM,
  HTML_RENDER_MAX_FIT_HEIGHT,
  HTML_RENDER_SELECTION_PARAM,
  htmlDocumentEndUrl,
  htmlRenderFileName,
  htmlRenderFitHeight,
  type HtmlRenderReference,
  reportsHtmlDocumentEnd,
} from "@t3tools/shared/htmlRender";
import { T, useGT, Var } from "gt-react";
import { Maximize2Icon } from "lucide-react";
import { type ComponentProps, useEffect, useState } from "react";

import { useAssetUrlRefresh } from "~/assets/assetUrls";
import { useLongLivedAssetUrl } from "~/assets/longLivedAssetUrls";
import { useOpenAssetUrlState } from "~/assets/openAssetUrl";
import { environmentCatalog } from "~/connection/catalog";
import { readEnvironmentReportsHtmlDocumentEnd } from "~/state/entities";

import { HtmlRenderDocument } from "../files/BrowserDocumentFrame";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { readRenderHeights, rememberRenderHeight, renderHeightKey } from "./htmlRenderHeights";
import { HtmlRenderDialog } from "./HtmlRenderDialog";
import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import { observeResize } from "~/lib/observeResize";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const MIN_URL_LIFE_MS = 5 * 60_000;

/** A page's URL that tells when all of it has arrived, where the server can. */
const pageUrl = (environmentId: EnvironmentId, url: string) =>
  readEnvironmentReportsHtmlDocumentEnd(environmentId) ? htmlDocumentEndUrl(url) : url;

/** A new try, only of a page that can tell it is unfinished. */
const retryUrl = (url: string, attempt: number) =>
  reportsHtmlDocumentEnd(url) ? pageAttemptUrl(url, attempt) : url;

function previewSrc(url: string, fullscreen: boolean) {
  const src = new URL(url, window.location.href);
  src.searchParams.set(HTML_RENDER_SELECTION_PARAM, "");
  if (fullscreen) src.searchParams.set(HTML_RENDER_FULLSCREEN_PARAM, "");
  return src.href;
}

/** The full-screen page. One that a dropped connection left unfinished loads again afterwards. */
function ExpandedHtmlRender(
  props: Omit<ComponentProps<typeof HtmlRenderDialog>, "onComplete"> & {
    readonly environmentId: EnvironmentId;
    readonly resource: AssetResource;
  },
) {
  const { environmentId, resource, ...dialog } = props;
  const { assetUrl, reconnects } = useOpenAssetUrlState(environmentId, resource);
  const [page, setPage] = useState({ src: props.src, reconnects });
  const [completeSrc, setCompleteSrc] = useState<string | null>(null);
  if (page.reconnects !== reconnects && page.src !== completeSrc && assetUrl._tag === "Success") {
    setPage({
      src: retryUrl(previewSrc(pageUrl(environmentId, assetUrl.url), true), reconnects),
      reconnects,
    });
  }
  return (
    <HtmlRenderDialog {...dialog} src={page.src} onComplete={() => setCompleteSrc(page.src)} />
  );
}

/** Mounted only for a page that is unfinished: a thread can show many that need not follow the connection. */
function NewSessionListener(props: {
  readonly environmentId: EnvironmentId;
  readonly onSession: () => void;
}) {
  const sessionGeneration = environmentCatalog.sessionGenerationAtom(props.environmentId);
  // A listener alone does not compute the atom, so nothing would follow the connection.
  useAtomMount(sessionGeneration);
  useAtomSubscribe(sessionGeneration, props.onSession);
  return null;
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
  // The frame keeps the first URL it loads, so later mints do not reload the page. One that is
  // unfinished when the environment has connected again takes the URL from then.
  const [loaded, setLoaded] = useState<{ src: string; expiresAt: number } | null>(null);
  const assetUrl = useLongLivedAssetUrl(loaded === null ? props.environmentId : null, resource);
  if (loaded === null && assetUrl._tag === "Success") {
    setLoaded({ src: pageUrl(props.environmentId, assetUrl.url), expiresAt: assetUrl.expiresAt });
  }
  const [attempt, setAttempt] = useState(0);
  const [isComplete, setIsComplete] = useState(false);
  const src = loaded === null ? null : retryUrl(loaded.src, attempt);
  const failed = loaded === null && assetUrl._tag === "Failure";
  const refresh = useAssetUrlRefresh(props.environmentId, resource);
  const [expandedSrc, setExpandedSrc] = useState<string | null>(null);
  const { onFullscreenChange } = props;
  // Tied to the viewer's lifetime: unmounting while expanded must still release
  // the timeline's follow pin, which a close handler alone never reaches.
  const expanded = expandedSrc !== null;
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
          {isComplete || !reportsHtmlDocumentEnd(src) ? null : (
            <NewSessionListener
              environmentId={props.environmentId}
              onSession={() => {
                setLoaded(null);
                setAttempt((value) => value + 1);
              }}
            />
          )}
          <HtmlRenderDocument
            key={src}
            src={previewSrc(src, false)}
            title={title}
            threadRef={props.threadRef}
            onAskInSideChat={props.onAskInSideChat}
            onCite={props.onCite}
            className="block size-full"
            containScroll
            awaitingHeight={knownHeight === undefined}
            onComplete={() => setIsComplete(true)}
            onContentHeight={(displayHeight, measured) => {
              // A held page asks for more than it gets, so its height would reopen it taller.
              const held = displayHeight < clampHtmlRenderFitHeight(measured.height);
              // Older published pages only send a height.
              rememberRenderHeight(
                renderHeightKey(props.environmentId, attachmentId, measured.width ?? width),
                held ? HTML_RENDER_MAX_FIT_HEIGHT : measured.height,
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
                        ? src
                        : await refresh().then(
                            (next) => next && pageUrl(props.environmentId, next),
                            () => null,
                          );
                    if (url !== null) {
                      setExpandedSrc(previewSrc(url, true));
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
      {expandedSrc !== null ? (
        <ExpandedHtmlRender
          environmentId={props.environmentId}
          resource={resource}
          src={expandedSrc}
          htmlRender={props.htmlRender}
          threadRef={props.threadRef}
          onAskInSideChat={props.onAskInSideChat}
          onCite={props.onCite}
          onClose={() => setExpandedSrc(null)}
        />
      ) : null}
    </div>
  );
}
