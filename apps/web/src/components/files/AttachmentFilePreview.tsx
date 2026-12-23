import { pageAttemptUrl } from "@t3tools/client-runtime/state/assets";
import { htmlDocumentEndUrl } from "@t3tools/shared/htmlRender";
import { readEnvironmentSignalsHtmlDocuments } from "~/state/entities";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import { useAtomValue } from "@effect/atom-react";
import { clientHostEnvironmentAtom } from "~/state/clientHostEnvironment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { filePreviewDelimiter } from "@t3tools/shared/delimitedPreview";
import type { AssetResource, EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import { downloadWithRetry, readFilePreviewResponse } from "@t3tools/client-runtime/file-preview";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Cause from "effect/Cause";
import {
  type FilePreviewDecodeError,
  isFilePreviewDecodeError,
  filePreviewKind,
  officePreviewKind,
  FILE_TEXT_PREVIEW_MAX_BYTES,
} from "@t3tools/shared/filePreview";
import {
  ChevronRightIcon,
  DownloadIcon,
  FolderOpenIcon,
  MessageSquarePlusIcon,
  Trash2Icon,
  WrapTextIcon,
  XIcon,
  CheckIcon,
  Code2Icon,
  CopyIcon,
  EyeIcon,
  Table2Icon,
} from "lucide-react";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { useEffectEvent, lazy, Suspense, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { type MessageResolver } from "~/i18n/messages";
import { useFormattingLocale } from "~/i18n/I18nProvider";

import { useAssetUrlRefresh } from "~/assets/assetUrls";
import { textDirection } from "~/textDirection";
import ChatMarkdown from "~/components/ChatMarkdown";
import { maskMarkdownFrontmatter } from "@t3tools/shared/markdownFrontmatter";
import { Button } from "~/components/ui/button";
import { ScrollArea } from "~/components/ui/scroll-area";
import { toastManager } from "~/components/ui/toast";
import { namedClipboardTarget, useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useClientSettings } from "~/hooks/useSettings";
import { useFileContextMenu } from "~/fileContextMenu";
import { cn } from "~/lib/utils";

import type { AttachPreviewFile } from "../media/mediaContent";
import { localFileUrl } from "./archiveImageUrl";
import { BinaryFilePreview } from "./BinaryFilePreview";
import { previewFailureText } from "./previewFailureMessages";
import { PreviewImage } from "./PreviewImage";
import { AudioPreview, browserCanPlayAudio } from "./AudioPreview";
import { BrowserDocumentFrame } from "./BrowserDocumentFrame";
import { DelimitedTablePreview } from "./DelimitedTablePreview";
import {
  FILE_SURFACE_SUBHEADER_CLASS,
  FileSurfaceAction,
  FileSurfaceFailure,
  FileSurfaceLoading,
  FileSurfaceNotice,
  selectRenderedContentOnSelectAll,
} from "./fileSurfaceChrome";
import { RenderedMarkdownFind } from "./RenderedMarkdownFind";

const LargeTextViewer = lazy(() => import("./LargeTextViewer"));

const OfficeFilePreview = lazy(() =>
  import("./OfficeFilePreview").then((module) => ({ default: module.OfficeFilePreview })),
);

const FontFilePreview = lazy(() =>
  import("./FontFilePreview").then((module) => ({ default: module.FontFilePreview })),
);

const MermaidFilePreview = lazy(() =>
  import("./MermaidFilePreview").then((module) => ({ default: module.MermaidFilePreview })),
);

const SourcePreview = lazy(() => import("./ReadOnlySourcePreview"));

const STALE_URL_MS = 5 * 60_000;

const blobKeys = new WeakMap<Blob, string>();
let nextBlobKey = 0;

function blobKey(blob: Blob) {
  const key = blobKeys.get(blob) ?? `blob:${nextBlobKey++}`;
  blobKeys.set(blob, key);
  return key;
}

export function ReadOnlySourcePreview(props: { name: string; text: string; wordWrap?: boolean }) {
  return (
    <Suspense fallback={<FileSurfaceLoading className="p-4" />}>
      <SourcePreview {...props} />
    </Suspense>
  );
}

function renderedToggleLabel(
  mode: "markdown" | "mermaid" | "html" | "table",
  rendered: boolean,
  resolve: MessageResolver,
): string {
  if (mode === "mermaid")
    return rendered ? resolve(msg("Show Mermaid source")) : resolve(msg("Show rendered diagram"));
  if (mode === "markdown")
    return rendered ? resolve(msg("Show markdown source")) : resolve(msg("Show rendered markdown"));
  if (mode === "table") return rendered ? resolve(msg("Show source")) : resolve(msg("Show table"));
  return rendered ? resolve(msg("Show HTML source")) : resolve(msg("Show rendered page"));
}

// Removing a video leaves its download open. React can reattach the ref in the same commit.
function cancelDetachedVideo(video: HTMLVideoElement | null) {
  if (!video) return;
  return () =>
    queueMicrotask(() => {
      if (video.isConnected) return;
      video.removeAttribute("src");
      video.load();
    });
}

export function AttachmentFilePreview(props: {
  name: string;
  mimeType: string;
  sizeBytes: number;
  file?: Blob | null;
  asset?:
    | { environmentId: EnvironmentId; attachmentId: string }
    | {
        environmentId: EnvironmentId;
        resource: Extract<AssetResource, { _tag: "media-file" | "draft-workspace-file" }>;
      };
  htmlRender?: boolean;
  /** Shows the source only, for a host that owns the rendered view and its toggle. */
  sourceOnly?: boolean;
  threadRef?: ScopedThreadRef;
  origin?: string;
  onAttachFile?: AttachPreviewFile | undefined;
  onRemove?: () => void;
  onClose?: () => void;
  /**
   * Set when a host header already names the file: the preview drops its own breadcrumb row and
   * renders its actions into this element. `null` while the host's slot is mounting.
   */
  actionsTarget?: HTMLElement | null | undefined;
}) {
  const isClientHost = useAtomValue(clientHostEnvironmentAtom(props.asset?.environmentId ?? null));
  const isLocalFile = !!props.file || isClientHost;
  const embedded = props.actionsTarget !== undefined;
  const kind = filePreviewKind(props);
  const officeKind = officePreviewKind(props);
  const delimiter = filePreviewDelimiter(props);
  const renderedMode = props.sourceOnly
    ? null
    : kind === "mermaid"
      ? "mermaid"
      : kind === "markdown"
        ? "markdown"
        : kind === "html"
          ? "html"
          : delimiter
            ? "table"
            : null;
  const attachmentId =
    props.asset && "attachmentId" in props.asset ? props.asset.attachmentId : undefined;
  const gt = useGT();
  const locale = useFormattingLocale();
  const sizeFormat = new Intl.NumberFormat(locale);
  const messages = useMessages();
  const readMessages = useEffectEvent(() => messages);
  const fileContextMenu = useFileContextMenu(props.asset?.environmentId ?? null);
  // Files read from the host can be shown in its file manager when that host is this machine.
  const hostPath = props.asset && "resource" in props.asset ? props.asset.resource.path : undefined;
  const revealLabel = hostPath ? fileContextMenu.capabilities.revealLabel : undefined;
  const reveal = () => {
    if (!hostPath || !props.asset) return;
    // The resolver needs a root to accept an absolute path, so split off the parent folder.
    // A backslash separates folders only in Windows paths; on POSIX it is part of a name.
    const windows = /^(?:[a-zA-Z]:[\\/]|\\\\)/.test(hostPath);
    const separator = windows
      ? Math.max(hostPath.lastIndexOf("/"), hostPath.lastIndexOf("\\"))
      : hostPath.lastIndexOf("/");
    void fileContextMenu.activate("reveal-in-folder", {
      environmentId: props.asset.environmentId,
      filePath: hostPath.slice(separator + 1),
      workspaceRoot: hostPath.slice(0, separator) || hostPath.slice(0, separator + 1),
    });
  };
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: namedClipboardTarget(props.name),
    onError: (error) =>
      toastManager.add({
        type: "error",
        title: gt`Could not copy file`,
        description: thrownErrorMessage(error, messages) ?? error.message,
      }),
  });
  // useAssetUrlRefresh keys its callback on these objects, so they must stay cached. Parents
  // rebuild `asset` on every render, so the attachment resource derives only from its fields.
  const assetResource = props.asset && "resource" in props.asset ? props.asset.resource : null;
  const attachmentResource = attachmentId
    ? {
        _tag: "attachment" as const,
        attachmentId,
        fileName: props.name,
        mimeType: props.mimeType,
        disposition: "inline" as const,
      }
    : null;
  const resource = assetResource ?? attachmentResource;
  const downloadResource = resource
    ? resource._tag === "draft-workspace-file"
      ? resource
      : { ...resource, disposition: "attachment" as const }
    : null;
  const refresh = useAssetUrlRefresh(
    props.file ? null : (props.asset?.environmentId ?? null),
    props.file ? null : resource,
  );
  const prepareDownload = useAssetUrlRefresh(props.asset?.environmentId ?? null, downloadResource);
  const [saving, setSaving] = useState(false);
  const [attaching, setAttaching] = useState(false);
  const [localUrl, setLocalUrl] = useState<{ file: Blob; url: string } | null>(null);
  const [remoteUrl, setRemoteUrl] = useState<string | null>(null);
  const [reconnects, setReconnects] = useState(0);
  /**
   * An HTML attachment's URL from a server whose pages tell when all of one has arrived, and the
   * tries at it (see `pageAttemptUrl`). Without that nothing shows that a page is unfinished.
   */
  const [signalledPage, setSignalledPage] = useState<{ url: string | null; attempt: number }>({
    url: null,
    attempt: 0,
  });
  const [renderedPreferred, setRendered] = useState(true);
  const rendered = renderedPreferred && props.sourceOnly !== true;
  const [revision, setRevision] = useState(0);
  const [content, setContent] = useState<{ text: string; truncated: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [contentError, setContentError] = useState<string | FilePreviewDecodeError | null>(null);
  const copyContents = useRef<(() => Promise<string>) | null>(null);
  const authorizedAt = useRef(0);
  /** The request that `remoteUrl` answers. */
  const openRequest = useRef<string | null>(null);
  /** The URL whose bytes a viewer that downloads for itself has read. */
  const loadedViewerUrl = useRef<string | null>(null);
  /** The URL whose ordinary HTML page has told that all of it arrived. */
  const arrivedPageUrl = useRef<string | null>(null);
  /** A large text's download is tried once more by itself, as `downloadWithRetry` does for others. */
  const retriedDownload = useRef(false);
  const reauthorize = useEffectEvent(() => refresh());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- creates a URL for the local file and revokes it on cleanup
  useEffect(() => {
    const file = props.file;
    if (!file) return;
    // oxlint-disable-next-line react/set-state-in-effect -- A new local file clears a failed read of the previous one.
    setError(null);
    let revoke: (() => void) | undefined;
    let disposed = false;
    void localFileUrl(file, props.name).then(
      (local) => {
        if (disposed) return local.revoke();
        revoke = local.revoke;
        setLocalUrl({ file, url: local.url });
      },
      () => {
        if (!disposed) setError(readMessages()(msg("The attachment is unavailable.")));
      },
    );
    return () => {
      disposed = true;
      revoke?.();
      setLocalUrl(null);
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Retry must read the local file again.
  }, [props.file, props.name, revision]);
  const url = props.file ? (localUrl?.file === props.file ? localUrl.url : null) : remoteUrl;
  const streamsText =
    kind === "text" &&
    (props.sizeBytes > FILE_TEXT_PREVIEW_MAX_BYTES ||
      (props.sizeBytes === 0 && (!resource || resource._tag === "attachment")));
  const needsText =
    kind === "text" || kind === "markdown" || kind === "mermaid" || (kind === "html" && !rendered);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches the file's text from its URL or Blob stream and aborts the request on cleanup
  useEffect(() => {
    if (!needsText || streamsText || !url) return;
    const controller = new AbortController();
    // oxlint-disable-next-line react/set-state-in-effect -- A new external resource must clear the previous response before loading.
    setContent(null);
    setContentError(null);
    const file = props.file;
    void (async () => {
      if (!file && Date.now() - authorizedAt.current > STALE_URL_MS) {
        const target = await reauthorize();
        if (controller.signal.aborted) return;
        if (!target)
          throw new Error(readMessages()(msg("Reconnect to the environment and try again.")));
        authorizedAt.current = Date.now();
        if (target !== url) {
          setRemoteUrl(target);
          return;
        }
      }
      const { signal } = controller;
      const result = file
        ? await readFilePreviewResponse({ ok: true, body: file.stream() }, signal)
        : await downloadWithRetry(
            async (_, isRetry) =>
              readFilePreviewResponse(
                await fetch(url, {
                  signal,
                  ...(props.sizeBytes > 0
                    ? { headers: { Range: `bytes=0-${FILE_TEXT_PREVIEW_MAX_BYTES}` } }
                    : {}),
                  cache: revision === 0 && !isRetry ? "default" : "reload",
                }),
                signal,
              ),
            { signal },
          );
      if (!controller.signal.aborted) setContent(result);
    })().catch((cause: unknown) => {
      if (!controller.signal.aborted)
        setContentError(
          isFilePreviewDecodeError(cause)
            ? cause
            : (thrownErrorMessage(cause, readMessages()) ??
                readMessages()(msg("Could not load this file."))),
        );
    });
    return () => controller.abort();
  }, [url, needsText, streamsText, revision, props.sizeBytes, props.file]);
  const unsupported = needsText && typeof contentError === "object" ? contentError : null;
  const failure = error ?? (needsText && typeof contentError === "string" ? contentError : null);
  const isLoaded = useEffectEvent(
    () =>
      failure === null &&
      (needsText && !streamsText
        ? content !== null || unsupported !== null
        : loadedViewerUrl.current === url || ["image", "audio", "video"].includes(kind)),
  );
  const signalsDocuments = useEffectEvent(
    () =>
      resource?._tag === "attachment" &&
      props.asset !== undefined &&
      readEnvironmentSignalsHtmlDocuments(props.asset.environmentId),
  );
  // A frame keeps the page it has for a URL it is given again. One that has not arrived was cut,
  // is stuck or is the browser's error page, and only another URL loads it again.
  const isUnfinishedPage = useEffectEvent(
    (next: string) =>
      kind === "html" &&
      rendered &&
      next === signalledPage.url &&
      arrivedPageUrl.current !== next &&
      loadedViewerUrl.current !== next,
  );
  const request = JSON.stringify([props.asset?.environmentId, resource, revision]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- authorizes a remote attachment URL from the server and ignores the result after cleanup
  useEffect(() => {
    if (props.file) return;
    // Losing or regaining the connection changes `refresh`, not the file: what is open stays, and
    // reconnecting loads again only what has not finished. That includes every HTML file, as only
    // an HTML render tells when it is complete.
    const isOpen = openRequest.current === request;
    if (isOpen && isLoaded()) return;
    let cancelled = false;
    if (!isOpen) {
      openRequest.current = null;
      setRemoteUrl(null);
      setError(null);
    }
    void refresh()
      .then((next) => {
        if (cancelled) return;
        if (!next) {
          if (isOpen) return;
          throw new Error(readMessages()(msg("Reconnect to the environment and try again.")));
        }
        authorizedAt.current = Date.now();
        openRequest.current = request;
        setError(null);
        setRemoteUrl(next);
        const retries = isOpen && isUnfinishedPage(next);
        const signals = signalsDocuments();
        setSignalledPage((current) =>
          !signals
            ? current.url === null
              ? current
              : { url: null, attempt: 0 }
            : current.url !== next
              ? { url: next, attempt: 0 }
              : retries
                ? { url: next, attempt: current.attempt + 1 }
                : current,
        );
        if (isOpen) setReconnects((value) => value + 1);
      })
      .catch((cause: unknown) => {
        if (!cancelled && !isOpen)
          setError(
            thrownErrorMessage(cause, readMessages()) ??
              readMessages()(msg("The attachment is unavailable.")),
          );
      });
    return () => {
      cancelled = true;
    };
  }, [props.file, refresh, request]);
  const defaultWordWrap = useClientSettings((settings) => settings.wordWrap);
  const [wordWrapOverride, setWordWrapOverride] = useState<boolean | null>(null);
  const wordWrap = wordWrapOverride ?? defaultWordWrap;
  const visibleContent = needsText ? content : null;
  const showsRawText =
    failure === null &&
    needsText &&
    (content !== null || streamsText) &&
    !(delimiter && rendered) &&
    !((kind === "markdown" || kind === "mermaid") && rendered);

  const readFile = async () => {
    if (props.file) return props.file;
    const target = await prepareDownload();
    if (!target) throw new Error(gt`Reconnect to the environment and try again.`);
    const response = await fetch(target);
    if (!response.ok) throw new Error(gt`The file could not be loaded. Try again.`);
    return response.blob();
  };

  const save = () => {
    setSaving(true);
    void settlePromise(async () => {
      const file = await readFile();
      // Blob downloads keep desktop's custom app scheme from navigating to an external browser.
      const downloadUrl = URL.createObjectURL(file);
      // Scheduled before the click so the URL is revoked even if the click throws.
      setTimeout(() => URL.revokeObjectURL(downloadUrl), 30_000);
      const anchor = document.createElement("a");
      anchor.href = downloadUrl;
      anchor.download = props.name;
      anchor.click();
    }).then((result) => {
      if (!AsyncResult.isSuccess(result)) {
        const cause = Cause.squash(result.cause);
        toastManager.add({
          type: "error",
          title: gt`Could not save file`,
          description: thrownErrorMessage(cause, messages) ?? gt`Please try again.`,
        });
      }
      setSaving(false);
    });
  };

  const basename = props.name.split(/[\\/]/).at(-1) ?? "";
  const dotIndex = basename.lastIndexOf(".");
  const extension =
    dotIndex > 0 && dotIndex < basename.length - 1 ? basename.slice(dotIndex + 1) : null;

  const handleViewerLoad = () => {
    loadedViewerUrl.current = url;
  };

  const body = failure ? (
    <FileSurfaceFailure
      message={failure}
      onRetry={() => {
        setError(null);
        setRevision((value) => value + 1);
      }}
    />
  ) : streamsText && url ? (
    <Suspense fallback={<FileSurfaceLoading />}>
      <LargeTextViewer
        key={`${url}:${rendered}:${revision}`}
        name={props.name}
        src={url}
        sizeBytes={props.sizeBytes}
        isLocalFile={isLocalFile}
        onRetry={() => setRevision((value) => value + 1)}
        onLoad={handleViewerLoad}
        onDownloadError={() => {
          if (retriedDownload.current) return;
          retriedDownload.current = true;
          setRevision((value) => value + 1);
        }}
        delimiter={rendered ? delimiter : null}
        copyContents={copyContents}
        wordWrap={wordWrap}
      />
    </Suspense>
  ) : !url || (needsText && !content && !unsupported) ? (
    <FileSurfaceLoading />
  ) : needsText && content ? (
    delimiter && rendered ? (
      <DelimitedTablePreview
        name={props.name}
        text={content.text}
        truncated={content.truncated}
        delimiter={delimiter}
      />
    ) : kind === "mermaid" && rendered ? (
      <Suspense fallback={<FileSurfaceLoading />}>
        <MermaidFilePreview text={content.text} />
      </Suspense>
    ) : kind === "markdown" && rendered ? (
      <RenderedMarkdownFind fileKey={url} content={content.text} rowCount={1}>
        <ScrollArea
          className="min-h-0 flex-1"
          aria-keyshortcuts="Space Shift+Space"
          onKeyDown={selectRenderedContentOnSelectAll}
        >
          <div data-markdown-find-row={0}>
            <ChatMarkdown
              text={maskMarkdownFrontmatter(content.text)}
              cwd={undefined}
              className="mx-auto max-w-4xl px-6 py-5"
            />
          </div>
        </ScrollArea>
      </RenderedMarkdownFind>
    ) : (
      <ReadOnlySourcePreview name={props.name} text={content.text} wordWrap={wordWrap} />
    )
  ) : kind === "archive" || kind === "sqlite" ? (
    <BinaryFilePreview
      key={revision}
      src={url}
      name={props.name}
      kind={kind}
      isLocalFile={isLocalFile}
      onRetry={() => setRevision((value) => value + 1)}
      onLoad={handleViewerLoad}
    />
  ) : kind === "font" ? (
    <Suspense fallback={<FileSurfaceLoading />}>
      <FontFilePreview src={url} name={props.name} onLoad={handleViewerLoad} />
    </Suspense>
  ) : officeKind ? (
    <Suspense fallback={<FileSurfaceLoading />}>
      <OfficeFilePreview
        src={url}
        name={props.name}
        kind={officeKind}
        sizeBytes={props.sizeBytes}
        isLocalFile={isLocalFile}
        onLoad={handleViewerLoad}
      />
    </Suspense>
  ) : kind === "pdf" || (kind === "html" && rendered) ? (
    <BrowserDocumentFrame
      src={
        kind === "html" && signalledPage.url === url
          ? pageAttemptUrl(htmlDocumentEndUrl(url), signalledPage.attempt)
          : url
      }
      title={props.name}
      pdf={kind === "pdf"}
      isLocalFile={isLocalFile}
      htmlRender={props.htmlRender === true}
      threadRef={props.threadRef}
      // The page that loads after a reconnect replaces the open one once it is ready.
      documentId={kind === "html" ? props.name : undefined}
      reconnects={reconnects}
      onComplete={handleViewerLoad}
      onArrive={() => {
        arrivedPageUrl.current = url;
      }}
      // Each mount signs or creates a new URL, so the URL cannot identify the file across visits.
      // A draft keeps its Blob key after upload, so finishing the upload does not reload the PDF.
      documentKey={
        kind !== "pdf"
          ? undefined
          : props.file
            ? blobKey(props.file)
            : props.asset && "attachmentId" in props.asset
              ? `${props.asset.environmentId}:${props.asset.attachmentId}`
              : undefined
      }
    />
  ) : kind === "audio" && browserCanPlayAudio(props) ? (
    <AudioPreview src={url} name={props.name} onError={() => setError(gt`Unable to load audio.`)} />
  ) : kind === "video" ? (
    <div className="flex min-h-0 flex-1 items-center justify-center bg-black">
      <video
        ref={cancelDetachedVideo}
        controls
        playsInline
        src={url}
        aria-label={props.name}
        className="max-h-full max-w-full"
        onError={() => setError(gt`Unable to load video.`)}
      />
    </div>
  ) : kind === "image" ? (
    <PreviewImage
      key={url}
      src={url}
      name={props.name}
      mimeType={props.mimeType}
      isLocalFile={isLocalFile}
      onError={setError}
    />
  ) : (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1 px-6 text-center">
      <p className="text-sm font-medium">
        <T>No preview for this file</T>
      </p>
      <p className="max-w-sm text-xs leading-relaxed text-muted-foreground">
        {unsupported ? (
          previewFailureText(unsupported, messages)
        ) : extension ? (
          <T>
            Save it to open in an app that supports <Var>{extension}</Var> files.
          </T>
        ) : (
          <T>Save it to open in an app that supports this format.</T>
        )}
      </p>
      {revealLabel ? (
        <Button variant="outline" size="sm" className="mt-3" onClick={reveal}>
          <FolderOpenIcon />
          {revealLabel}
        </Button>
      ) : null}
    </div>
  );

  const title = voiceMessageDuration(props) === null ? props.name : gt`Audio preview`;
  const breadcrumb = (
    <div className="flex min-w-0 flex-1 items-center text-xs">
      <span className="shrink-0 px-0.5 text-muted-foreground">
        {props.origin ?? gt`Attachment`}
      </span>
      <ChevronRightIcon className="mx-1 size-3.5 shrink-0 text-muted-foreground/60" />
      <span
        aria-current="page"
        dir={textDirection(title)}
        className="min-w-0 truncate px-0.5 font-medium text-foreground"
      >
        {title}
      </span>
      {props.sizeBytes > 0 ? (
        <span className="ml-2 shrink-0 text-muted-foreground">
          {formatAttachmentSize(props.sizeBytes, messages, locale)}
        </span>
      ) : null}
    </div>
  );
  const actions = (
    <>
      {showsRawText ? (
        <FileSurfaceAction
          label={wordWrap ? gt`Disable word wrap` : gt`Enable word wrap`}
          pressed={wordWrap}
          onPress={() => setWordWrapOverride(!wordWrap)}
        >
          <WrapTextIcon className="size-3.5" />
        </FileSurfaceAction>
      ) : null}
      {renderedMode ? (
        <FileSurfaceAction
          label={renderedToggleLabel(renderedMode, rendered, messages)}
          pressed={rendered}
          onPress={() => setRendered((value) => !value)}
        >
          {rendered ? (
            <Code2Icon className="size-3.5" />
          ) : renderedMode === "table" ? (
            <Table2Icon className="size-3.5" />
          ) : (
            <EyeIcon className="size-3.5" />
          )}
        </FileSurfaceAction>
      ) : null}
      {failure === null && (visibleContent || streamsText) ? (
        <FileSurfaceAction
          label={
            isCopied ? gt`Copied` : visibleContent?.truncated ? gt`Copy preview` : gt`Copy contents`
          }
          onPress={() => {
            if (visibleContent) {
              void copyToClipboard(visibleContent.text, undefined);
              return;
            }
            const copy = copyContents.current;
            if (!copy) {
              toastManager.add({
                type: "error",
                title: gt`Could not copy file`,
                description: gt`Wait for the file to finish loading before copying.`,
              });
              return;
            }
            void copy()
              .then((text) => copyToClipboard(text, undefined))
              .catch((cause: unknown) =>
                toastManager.add({
                  type: "error",
                  title: gt`Could not copy file`,
                  description: thrownErrorMessage(cause, messages) ?? gt`Try again.`,
                }),
              );
          }}
        >
          {isCopied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
        </FileSurfaceAction>
      ) : null}
      {revealLabel && !embedded ? (
        <FileSurfaceAction label={revealLabel} onPress={reveal}>
          <FolderOpenIcon className="size-3.5" />
        </FileSurfaceAction>
      ) : null}
      {url ? (
        <FileSurfaceAction
          label={saving ? gt`Preparing file…` : gt`Save file`}
          disabled={saving}
          onPress={save}
        >
          <DownloadIcon className="size-3.5" />
        </FileSurfaceAction>
      ) : null}
      {props.onAttachFile && url ? (
        <FileSurfaceAction
          label={gt`Add to chat`}
          disabled={attaching}
          onPress={() => {
            setAttaching(true);
            void props
              .onAttachFile?.(async () => {
                const blob = await readFile();
                return new File([blob], props.name, { type: props.mimeType });
              })
              .finally(() => setAttaching(false));
          }}
        >
          <MessageSquarePlusIcon className="size-3.5" />
        </FileSurfaceAction>
      ) : null}
      {props.onRemove ? (
        <FileSurfaceAction label={gt`Remove from draft`} onPress={props.onRemove}>
          <Trash2Icon className="size-3.5" />
        </FileSurfaceAction>
      ) : null}
      {props.onClose ? (
        <FileSurfaceAction
          label={gt({ context: "button, closes the file preview" })`Close`}
          onPress={props.onClose}
        >
          <XIcon className="size-3.5" />
        </FileSurfaceAction>
      ) : null}
    </>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
      {embedded ? (
        props.actionsTarget ? (
          createPortal(actions, props.actionsTarget)
        ) : null
      ) : (
        <div className={cn(FILE_SURFACE_SUBHEADER_CLASS)} data-surface-subheader>
          {breadcrumb}
          {actions}
        </div>
      )}
      {visibleContent?.truncated ? (
        <FileSurfaceNotice>
          {props.sizeBytes > 0
            ? gt`Preview limited to the first 1 MB of a ${{ size: sizeFormat.format(props.sizeBytes) }} byte file. Save the file to read it in full.`
            : gt`Preview limited to the first 1 MB. Save the file to read it in full.`}
        </FileSurfaceNotice>
      ) : null}
      {body}
    </div>
  );
}
