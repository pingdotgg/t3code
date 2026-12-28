import {
  type DownloadProgress,
  withDownloadProgress,
} from "@t3tools/client-runtime/download-progress";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  errorDisplayMessage,
  MarkedText,
  messageFromError,
  translatableMessage,
  translatableError,
} from "@t3tools/client-runtime/errors";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import * as Dialog from "../components/ui/Dialog";
import { msg, useMessages } from "gt-react-native";
import { filePreviewDelimiter, parseDelimitedPreview } from "@t3tools/shared/delimitedPreview";
import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { downloadWithRetry, readFilePreviewResponse } from "@t3tools/client-runtime/file-preview";
import {
  isFilePreviewDecodeError,
  filePreviewKind,
  FILE_TEXT_PREVIEW_MAX_BYTES,
} from "@t3tools/shared/filePreview";
import { fetch } from "expo/fetch";
import { File } from "expo-file-system";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useEffect, useRef, useState } from "react";

import type { FileBackedComposerAttachment } from "./composerImages";
import { localAttachmentPreviewAtom, localAttachmentPreviewState } from "./localAttachmentPreview";
import { downloadAndShareAttachment, shareLocalAttachment } from "./attachmentDownload";
import {
  type AuthorizedAssetUrl,
  refreshAssetUrl,
  useFreshAssetUrl,
  useNewSession,
  useRefreshAssetUrl,
} from "../state/assets";
import { useShownValue } from "./useShownValue";
import { attachmentDocumentPresentation } from "./attachmentDocumentPresentation";

const isLocalUri = (uri: string) => /^(file|content):/.test(uri);

/** Signed asset URLs live for an hour; treat anything older than this as worth re-minting. */
const STALE_URL_MS = 5 * 60_000;

interface AttachmentTextKey {
  readonly uri: string;
  /** When a remote `uri` was signed; null for local files. */
  readonly authorizedAt: number | null;
  readonly environmentId: EnvironmentId | null;
  readonly resource: AssetResource;
  readonly sizeBytes: number;
  readonly revision: number;
}

async function readAttachmentText(
  key: AttachmentTextKey,
  signal: AbortSignal,
  newUrl: string | null,
  update: (received: number, total?: number) => void,
) {
  if (isLocalUri(key.uri)) {
    return readFilePreviewResponse({ ok: true, body: new File(key.uri).readableStream() }, signal);
  }
  // Reauthorize before source reads; the opening URL may have expired.
  let target = newUrl ?? key.uri;
  if (!newUrl && (key.authorizedAt === null || Date.now() - key.authorizedAt > STALE_URL_MS)) {
    const refreshed =
      key.environmentId === null
        ? null
        : await refreshAssetUrl(key.environmentId, key.resource, signal).catch(() => null);
    if (!refreshed) throw translatableError(msg("Reconnect to this environment and try again."));
    target = refreshed;
  }
  const response = await fetch(target, {
    signal,
    headers: {
      ...(key.sizeBytes > 0 ? { Range: `bytes=0-${FILE_TEXT_PREVIEW_MAX_BYTES}` } : {}),
      ...(key.revision > 0 ? { "Cache-Control": "no-cache" } : {}),
    },
  });
  // The size of a host file can be out of date, but an attachment never changes.
  const size = key.resource._tag === "attachment" ? key.sizeBytes : 0;
  return readFilePreviewResponse(response, signal, size, update);
}

class AttachmentTextReadError extends Schema.TaggedError<AttachmentTextReadError>()(
  "AttachmentTextReadError",
  {
    message: Schema.String,
    i18nMessage: Schema.optionalKey(MarkedText),
    cause: Schema.Defect(),
  },
) {}

export const attachmentProgress = Atom.family((_uri: string | null) =>
  Atom.make<DownloadProgress | null>(null),
);

// Plain-object keys compare structurally (Effect `Equal`/`Hash`). Unmounting the
// last reader interrupts the read, which aborts the fetch.
export const attachmentTextAtom = Atom.family((key: AttachmentTextKey) =>
  Atom.make((get) =>
    Effect.tryPromise({
      try: (signal) => {
        const progress = attachmentProgress(key.uri);
        return withDownloadProgress(
          signal,
          (value) => get.set(progress, value),
          (update) =>
            downloadWithRetry((newUrl) => readAttachmentText(key, signal, newUrl, update), {
              signal,
              canRetry: () => !isLocalUri(key.uri),
              refresh: async () =>
                key.environmentId && refreshAssetUrl(key.environmentId, key.resource, signal),
            }),
        );
      },
      catch: (cause) =>
        new AttachmentTextReadError({
          ...(cause instanceof Error
            ? messageFromError(cause)
            : translatableMessage(msg("Could not read this file."))),
          cause,
        }),
    }),
  ).pipe(Atom.withLabel("attachment-text")),
);

export const noAttachmentText = Atom.make(
  AsyncResult.initial<{ text: string; truncated: boolean }, AttachmentTextReadError>(),
).pipe(Atom.withLabel("attachment-text:none"));

/** Captured bytes never resolve against the workspace. */
export function useAttachmentDocument(input: {
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly attachmentId: string;
  readonly environmentId: EnvironmentId | null;
  readonly attachment: FileBackedComposerAttachment | null;
}) {
  const resolve = useMessages();
  const richKind = filePreviewKind(input);
  const kind =
    richKind === "epub" && !input.attachment && input.environmentId
      ? "epub"
      : filePreviewKind(input, { richDocuments: false });
  const delimiter = filePreviewDelimiter(input);
  const shareController = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- aborts the in-flight attachment share download when the component unmounts
  useEffect(() => () => shareController.current?.abort(), []);
  const resource = {
    _tag: "attachment" as const,
    attachmentId: input.attachmentId,
    fileName: input.name,
    mimeType: input.mimeType,
    disposition: "inline" as const,
  };
  const environmentId = input.attachment ? null : input.environmentId;
  const refresh = useRefreshAssetUrl(environmentId, resource);
  const [rendered, setRendered] = useState(true);
  const [revision, setRevision] = useState(0);
  const [sharing, setSharing] = useState(false);
  const attachment = input.attachment;
  const localPreviewAtom = localAttachmentPreviewAtom(attachment);
  const localPreview = localAttachmentPreviewState(useAtomValue(localPreviewAtom));
  const refreshLocalPreview = useAtomRefresh(localPreviewAtom);
  const remote = useFreshAssetUrl(environmentId, attachment ? null : resource, revision);
  const needsText = kind === "text" || kind === "markdown" || (kind === "html" && !rendered);
  // The first URL stays until Retry: a dropped connection clears `remote`, but not the file's own
  // download. A text of unknown size is read again from the URL minted after a reconnect, as
  // nothing shows that a read of it was cut.
  const urlKey = JSON.stringify([environmentId, resource, revision]);
  const [kept, setKept] = useState<{ key: string; url: AuthorizedAssetUrl } | null>(null);
  const freshUrl = AsyncResult.isSuccess(remote) && !remote.waiting ? remote.value : null;
  const keepsUrl = !needsText || input.sizeBytes > 0;
  if (freshUrl !== null && (kept?.key !== urlKey || (!keepsUrl && kept.url !== freshUrl)))
    setKept({ key: urlKey, url: freshUrl });
  const remoteUrl = kept?.key === urlKey ? kept.url : freshUrl;
  const uri = attachment ? localPreview.uri : (remoteUrl?.url ?? null);
  const text = useAtomValue(
    uri && needsText
      ? attachmentTextAtom({
          uri,
          authorizedAt: remoteUrl?.authorizedAt ?? null,
          environmentId,
          resource,
          sizeBytes: input.sizeBytes,
          revision,
        })
      : noAttachmentText,
  );
  const content = useShownValue(
    urlKey,
    needsText && AsyncResult.isSuccess(text) ? text.value : null,
  );
  const readError = content === null ? Option.getOrNull(AsyncResult.error(text)) : null;
  const openNative = needsText && isFilePreviewDecodeError(readError?.cause);
  const contentError =
    readError && !openNative
      ? (errorDisplayMessage(readError, resolve) ?? resolve(msg("Could not read this file.")))
      : null;
  const table =
    content && delimiter
      ? parseDelimitedPreview(content.text, delimiter, { inputComplete: !content.truncated })
      : null;
  const presentation = attachmentDocumentPresentation({
    kind,
    hasTable: table !== null,
    hasEnvironment: input.environmentId !== null,
    rendered,
  });
  const error = attachment
    ? localPreview.error &&
      (errorDisplayMessage(localPreview.error, resolve) ??
        resolve(msg("The local file is unavailable.")))
    : remoteUrl === null && AsyncResult.isFailure(remote)
      ? (errorDisplayMessage(Option.getOrNull(AsyncResult.error(remote)), resolve) ??
        resolve(msg("The attachment is unavailable.")))
      : null;
  const [loadFailed, setLoadFailed] = useState(false);
  const loadError = loadFailed && !needsText ? resolve(msg("Could not read this file.")) : null;
  const retriedLoad = useRef(false);
  const [loadedRevision, setLoadedRevision] = useState(-1);
  if (needsText && loadedRevision !== -1) setLoadedRevision(-1);
  const reload = () => {
    setLoadFailed(false);
    setRevision((value) => value + 1);
    if (attachment) refreshLocalPreview();
  };
  const handleLoad = () => setLoadedRevision(revision);
  const handleLoadError = () => {
    if (retriedLoad.current) return setLoadFailed(true);
    retriedLoad.current = true;
    reload();
  };
  useNewSession(environmentId, () => {
    retriedLoad.current = false;
    // Android sets no time limit, so a load over a connection that went silent never fails.
    const loaded = needsText
      ? content !== null || openNative
      : loadError === null && (loadedRevision === revision || !["html", "epub"].includes(kind));
    if (!loaded) reload();
  });
  const share = async () => {
    if (!uri || sharing) return;
    setSharing(true);
    const controller = new AbortController();
    shareController.current = controller;
    const request = {
      attachment: { name: input.name, mimeType: input.mimeType },
      signal: controller.signal,
    };
    const result = await settlePromise(async () => {
      if (isLocalUri(uri)) await shareLocalAttachment({ ...request, uri });
      else await downloadAndShareAttachment({ ...request, url: (await refresh()) ?? uri });
    });
    if (shareController.current === controller) shareController.current = null;
    if (controller.signal.aborted) return;
    setSharing(false);
    if (AsyncResult.isFailure(result)) {
      const cause = squashAtomCommandFailure(result);
      Dialog.alert(
        resolve(msg("Could not share file")),
        errorDisplayMessage(cause, resolve) ?? resolve(msg("Please try again.")),
      );
    }
  };
  return {
    kind: openNative ? ("unsupported" as const) : kind,
    ...presentation,
    progress: attachmentProgress(uri),
    uri,
    /** Native viewers resolve their own fresh URL from this instead of reusing `uri`. */
    resource,
    content,
    table,
    error: error ?? contentError ?? loadError,
    needsText: needsText && !openNative,
    rendered,
    setRendered,
    revision,
    retry: () => {
      retriedLoad.current = false;
      reload();
    },
    /** For a web view that loads `uri`. A load that fails is tried once more, then the error shows. */
    loadEvents: { onLoad: handleLoad, onLoadError: handleLoadError },
    share,
    sharing,
  };
}
