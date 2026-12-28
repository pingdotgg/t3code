import { useAtomValue } from "@effect/atom-react";
import { EMPTY_HTML_RENDER_DOCUMENT_ATOM } from "@t3tools/client-runtime/state/assets";
import type { AssetResource } from "@t3tools/contracts/assets";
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
import * as Atom from "effect/reactivity/Atom";
import { T, useGT, Var } from "gt-react";
import { Maximize2Icon } from "lucide-react";
import { type ComponentProps, useEffect, useState } from "react";

import { useAssetUrlRefresh } from "~/assets/assetUrls";
import { htmlRenderBlobUrlAtom, htmlRenderDocumentAtom } from "~/assets/htmlRenderUrls";
import { useOpenAssetUrlState } from "~/assets/openAssetUrl";

import { HtmlRenderDocument } from "../files/BrowserDocumentFrame";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { readRenderHeights, rememberRenderHeight, renderHeightKey } from "./htmlRenderHeights";
import { HtmlRenderDialog } from "./HtmlRenderDialog";
import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import { observeResize } from "~/lib/observeResize";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const MIN_URL_LIFE_MS = 5 * 60_000;
const EMPTY_BLOB_URL_ATOM = Atom.make<string | null>(null);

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
    setPage({ src: previewSrc(assetUrl.url, true), reconnects });
  }
  return (
    <HtmlRenderDialog {...dialog} src={page.src} onComplete={() => setCompleteSrc(page.src)} />
  );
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
  // Keep the first remote URL it loads, so later mints do not reload the page.
  const [loadedRemote, setLoadedRemote] = useState<{ src: string; expiresAt: number } | null>(null);
  const doc = useAtomValue(
    loadedRemote === null
      ? htmlRenderDocumentAtom({ environmentId: props.environmentId, attachmentId, title })
      : EMPTY_HTML_RENDER_DOCUMENT_ATOM,
  );
  if (loadedRemote === null && doc._tag === "Remote") {
    setLoadedRemote({ src: doc.url, expiresAt: doc.expiresAt });
  }
  const isCached = doc._tag === "Cached";
  const cachedSrc = useAtomValue(
    isCached
      ? htmlRenderBlobUrlAtom({
          environmentId: props.environmentId,
          attachmentId,
          title,
          fullscreen: false,
        })
      : EMPTY_BLOB_URL_ATOM,
  );
  // A cached page is a blob: URL that already carries the selection script, so it takes no params.
  const src = cachedSrc ?? (loadedRemote === null ? null : previewSrc(loadedRemote.src, false));
  const failed = src === null && doc._tag === "Failure";
  const refresh = useAssetUrlRefresh(props.environmentId, resource);
  const [expandedState, setExpandedState] = useState<
    { readonly kind: "cached" } | { readonly kind: "remote"; readonly src: string } | null
  >(null);
  const expandedCachedSrc = useAtomValue(
    expandedState?.kind === "cached"
      ? htmlRenderBlobUrlAtom({
          environmentId: props.environmentId,
          attachmentId,
          title,
          fullscreen: true,
        })
      : EMPTY_BLOB_URL_ATOM,
  );
  const expandedSrc =
    expandedState?.kind === "cached"
      ? expandedCachedSrc
      : expandedState?.kind === "remote"
        ? expandedState.src
        : null;
  const { onFullscreenChange } = props;
  // Tied to the viewer's lifetime: unmounting while expanded must still release
  // the timeline's follow pin, which a close handler alone never reaches.
  const expanded = expandedState !== null;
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
            src={src}
            title={title}
            threadRef={props.threadRef}
            onAskInSideChat={props.onAskInSideChat}
            onCite={props.onCite}
            className="block size-full"
            containScroll
            awaitingHeight={knownHeight === undefined}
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
                    if (isCached) {
                      setExpandedState({ kind: "cached" });
                      return;
                    }
                    const url =
                      loadedRemote !== null && loadedRemote.expiresAt - Date.now() > MIN_URL_LIFE_MS
                        ? loadedRemote.src
                        : await refresh().catch(() => null);
                    if (url !== null) {
                      setExpandedState({ kind: "remote", src: previewSrc(url, true) });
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
          {expandedSrc === null ? null : expandedState?.kind === "cached" ? (
            <HtmlRenderDialog
              src={expandedSrc}
              htmlRender={props.htmlRender}
              threadRef={props.threadRef}
              onAskInSideChat={props.onAskInSideChat}
              onCite={props.onCite}
              onClose={() => setExpandedState(null)}
            />
          ) : (
            <ExpandedHtmlRender
              environmentId={props.environmentId}
              resource={resource}
              src={expandedSrc}
              htmlRender={props.htmlRender}
              threadRef={props.threadRef}
              onAskInSideChat={props.onAskInSideChat}
              onCite={props.onCite}
              onClose={() => setExpandedState(null)}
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
