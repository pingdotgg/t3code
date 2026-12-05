import { useAtomValue } from "@effect/atom-react";
import { clientHostEnvironmentAtom } from "~/state/clientHostEnvironment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { filePreviewDelimiter } from "@t3tools/shared/delimitedPreview";
import type { AssetResource, EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import { readFilePreviewResponse } from "@t3tools/client-runtime/file-preview";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Cause from "effect/Cause";
import {
  filePreviewKind,
  modelPreviewKind,
  officePreviewKind,
  FILE_TEXT_PREVIEW_MAX_BYTES,
} from "@t3tools/shared/filePreview";
import type { ModelSummary } from "@t3tools/client-runtime/model-preview/load";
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
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { m, type MessageResolver } from "~/i18n/messages";
import { useFormattingLocale } from "~/i18n/I18nProvider";

import { useAssetUrlRefresh } from "~/assets/assetUrls";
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
import { modelStatsLabel } from "./modelStats";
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
  FileSurfaceUnavailable,
  selectRenderedContentOnSelectAll,
} from "./fileSurfaceChrome";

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

const ModelViewer = lazy(() => import("./ModelViewer"));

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
  /**
   * Names the bytes behind `asset` for a preview that stays mounted while its file changes:
   * a new value re-signs the file and reloads it in place.
   */
  contentRevision?: string;
  /** A workspace 3D model's path and how to address its companion files beside it. */
  modelWorkspace?: {
    readonly path: string;
    readonly resource: (path: string) => AssetResource;
    readonly onCompanionRevisions?: (revisions: ReadonlyMap<string, string>) => void;
    /** A new content revision could not be signed or loaded; the shown scene stays. */
    readonly onReloadFailed?: () => void;
  };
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
  const modelKind = kind === "model" ? modelPreviewKind(props) : null;
  const [modelSummary, setModelSummary] = useState<ModelSummary | null>(null);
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
        description: error.message,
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
  const [renderedPreferred, setRendered] = useState(true);
  const rendered = renderedPreferred && props.sourceOnly !== true;
  const [revision, setRevision] = useState(0);
  const [content, setContent] = useState<{ text: string; truncated: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [contentError, setContentError] = useState<string | null>(null);
  const copyContents = useRef<(() => Promise<string>) | null>(null);
  const authorizedAt = useRef(0);
  const revokeLocalUrl = useRef<(() => void) | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- creates a URL for the local file and revokes it on cleanup
  useEffect(() => {
    const file = props.file;
    if (!file) return;
    // oxlint-disable-next-line react/set-state-in-effect -- A new local file clears a failed read of the previous one.
    setError(null);
    let revoke: (() => void) | undefined;
    let disposed = false;
    // A model keeps the previous file's URL until the next one is ready, so the viewer swaps
    // scenes in place instead of remounting; the old URL is revoked once it is replaced.
    const keepPrevious = modelKind !== null;
    const previous = keepPrevious ? revokeLocalUrl.current : null;
    void localFileUrl(file, props.name).then(
      (local) => {
        if (disposed) return local.revoke();
        revoke = local.revoke;
        previous?.();
        if (revokeLocalUrl.current === previous) revokeLocalUrl.current = null;
        setLocalUrl({ file, url: local.url });
      },
      () => {
        if (!disposed) setError(m(msg("The attachment is unavailable.")));
      },
    );
    return () => {
      disposed = true;
      if (keepPrevious && revoke) {
        revokeLocalUrl.current = revoke;
        return;
      }
      revoke?.();
      setLocalUrl(null);
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Retry must read the local file again.
  }, [props.file, props.name, modelKind, revision]);
  // Declared after the effect above so its unmount cleanup sees the URL that effect hands over.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- revokes a model's held local URL when the preview goes away
  useEffect(
    () => () => {
      revokeLocalUrl.current?.();
      revokeLocalUrl.current = null;
    },
    [],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- authorizes a remote attachment URL from the server and ignores the result after cleanup
  useEffect(() => {
    if (props.file) return;
    let cancelled = false;
    // oxlint-disable-next-line react/set-state-in-effect -- A new preview request clears its previous URL and error.
    setRemoteUrl(null);
    setError(null);
    void refresh()
      .then((url) => {
        if (cancelled) return;
        if (!url) throw new Error(m(msg("Reconnect to the environment and try again.")));
        authorizedAt.current = Date.now();
        setRemoteUrl(url);
      })
      .catch((cause: unknown) => {
        if (!cancelled)
          setError(thrownErrorMessage(cause, m) ?? m(msg("The attachment is unavailable.")));
      });
    return () => {
      cancelled = true;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Retry must reauthorize the remote file.
  }, [props.file, refresh, revision]);
  const [shownContent, setShownContent] = useState(props.contentRevision);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-signs a changed file without clearing the shown URL, so the open preview swaps content in place
  useEffect(() => {
    if (props.file || props.contentRevision === shownContent) return;
    let cancelled = false;
    const next = props.contentRevision;
    void refresh()
      .then((target) => {
        if (cancelled) return;
        if (!target) {
          props.modelWorkspace?.onReloadFailed?.();
          return;
        }
        authorizedAt.current = Date.now();
        setRemoteUrl(target);
        setShownContent(next);
      })
      .catch(() => {
        if (!cancelled) props.modelWorkspace?.onReloadFailed?.();
      });
    return () => {
      cancelled = true;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Only a new content revision re-signs; the first URL comes from the effect above.
  }, [props.contentRevision]);
  const url = props.file
    ? localUrl && (localUrl.file === props.file || modelKind)
      ? localUrl.url
      : null
    : remoteUrl;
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
        const target = await refresh();
        if (controller.signal.aborted) return;
        if (!target) throw new Error(m(msg("Reconnect to the environment and try again.")));
        authorizedAt.current = Date.now();
        if (target !== url) {
          setRemoteUrl(target);
          return;
        }
      }
      const response = file
        ? { ok: true, body: file.stream() }
        : await fetch(url, {
            signal: controller.signal,
            ...(props.sizeBytes > 0
              ? { headers: { Range: `bytes=0-${FILE_TEXT_PREVIEW_MAX_BYTES}` } }
              : {}),
            cache: revision === 0 ? "default" : "reload",
          });
      const result = await readFilePreviewResponse(response, controller.signal);
      if (!controller.signal.aborted) setContent(result);
    })().catch((cause: unknown) => {
      if (!controller.signal.aborted)
        setContentError(thrownErrorMessage(cause, m) ?? m(msg("Could not load this file.")));
    });
    return () => controller.abort();
  }, [url, needsText, streamsText, revision, props.sizeBytes, props.file, refresh]);
  const failure = error ?? (needsText ? contentError : null);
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
          description: thrownErrorMessage(cause, m) ?? gt`Please try again.`,
        });
      }
      setSaving(false);
    });
  };

  const basename = props.name.split(/[\\/]/).at(-1) ?? "";
  const dotIndex = basename.lastIndexOf(".");
  const extension =
    dotIndex > 0 && dotIndex < basename.length - 1 ? basename.slice(dotIndex + 1) : null;

  // Blender runs in a thread's workspace, so a `.blend` outside one has nothing to export it.
  const body = /\.blend$/i.test(basename) ? (
    <FileSurfaceUnavailable
      message={gt`Blender previews need the .blend in a workspace. Save it in a project's folder and open it from Workspace Files.`}
    />
  ) : failure ? (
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
        delimiter={rendered ? delimiter : null}
        copyContents={copyContents}
        wordWrap={wordWrap}
      />
    </Suspense>
  ) : !url || (needsText && !content) ? (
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
      <ScrollArea className="min-h-0 flex-1" onKeyDown={selectRenderedContentOnSelectAll}>
        <ChatMarkdown
          text={maskMarkdownFrontmatter(content.text)}
          cwd={undefined}
          className="mx-auto max-w-4xl px-6 py-5"
        />
      </ScrollArea>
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
    />
  ) : modelKind ? (
    <Suspense fallback={<FileSurfaceLoading />}>
      <ModelViewer
        key={revision}
        src={url}
        contentRevision={shownContent}
        attachmentKey={attachmentId ?? (props.file ? blobKey(props.file) : props.name)}
        name={props.name}
        format={modelKind}
        environmentId={props.asset?.environmentId ?? null}
        workspace={props.modelWorkspace ?? null}
        onSummary={setModelSummary}
        onRetry={() => setRevision((value) => value + 1)}
      />
    </Suspense>
  ) : kind === "font" ? (
    <Suspense fallback={<FileSurfaceLoading />}>
      <FontFilePreview src={url} name={props.name} />
    </Suspense>
  ) : officeKind ? (
    <Suspense fallback={<FileSurfaceLoading />}>
      <OfficeFilePreview
        src={url}
        name={props.name}
        kind={officeKind}
        sizeBytes={props.sizeBytes}
        isLocalFile={isLocalFile}
      />
    </Suspense>
  ) : kind === "pdf" || kind === "html" ? (
    <BrowserDocumentFrame
      src={url}
      title={props.name}
      pdf={kind === "pdf"}
      isLocalFile={isLocalFile}
      htmlRender={props.htmlRender === true}
      threadRef={props.threadRef}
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
        {extension ? (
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

  const breadcrumb = (
    <div className="flex min-w-0 flex-1 items-center text-xs">
      <span className="shrink-0 px-0.5 text-muted-foreground">
        {props.origin ?? gt`Attachment`}
      </span>
      <ChevronRightIcon className="mx-1 size-3.5 shrink-0 text-muted-foreground/60" />
      <span aria-current="page" className="min-w-0 truncate px-0.5 font-medium text-foreground">
        {props.name}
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
      {modelSummary ? (
        <span className="ml-2 min-w-0 truncate px-1 text-xs text-muted-foreground">
          {modelStatsLabel(modelSummary, gt, locale)}
        </span>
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
                  description: thrownErrorMessage(cause, m) ?? gt`Try again.`,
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
