import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  errorDisplayMessage,
  MarkedText,
  messageFromError,
  translatableMessage,
  translatableError,
} from "@t3tools/client-runtime/errors";
import { Atom, AsyncResult } from "effect/reactivity";
import { EMPTY_HTML_RENDER_DOCUMENT_ATOM } from "@t3tools/client-runtime/state/assets";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import * as Dialog from "../components/ui/Dialog";
import { msg, useMessages } from "gt-react-native";
import { filePreviewDelimiter, parseDelimitedPreview } from "@t3tools/shared/delimitedPreview";
import type { AssetResource, EnvironmentId } from "@t3tools/contracts";
import { readFilePreviewResponse } from "@t3tools/client-runtime/file-preview";
import { filePreviewKind, FILE_TEXT_PREVIEW_MAX_BYTES } from "@t3tools/shared/filePreview";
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
  htmlRenderDocumentAtom,
  refreshAssetUrl,
  useFreshAssetUrl,
  useRefreshAssetUrl,
} from "../state/assets";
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

async function readAttachmentText(key: AttachmentTextKey, signal: AbortSignal) {
  if (isLocalUri(key.uri)) {
    return readFilePreviewResponse({ ok: true, body: new File(key.uri).readableStream() }, signal);
  }
  // Reauthorize before source reads; the opening URL may have expired.
  let target = key.uri;
  if (key.authorizedAt === null || Date.now() - key.authorizedAt > STALE_URL_MS) {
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
  return readFilePreviewResponse(response, signal);
}

class AttachmentTextReadError extends Schema.TaggedError<AttachmentTextReadError>()(
  "AttachmentTextReadError",
  {
    message: Schema.String,
    i18nMessage: Schema.optionalKey(MarkedText),
    cause: Schema.Defect(),
  },
) {}

// Plain-object keys compare structurally (Effect `Equal`/`Hash`). Unmounting the
// last reader interrupts the read, which aborts the fetch.
export const attachmentTextAtom = Atom.family((key: AttachmentTextKey) =>
  Atom.make(
    Effect.tryPromise({
      try: (signal) => readAttachmentText(key, signal),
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
  readonly htmlRender?: boolean;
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
  const isHtmlRender = input.htmlRender === true && !input.attachment && environmentId !== null;
  const htmlDoc = useAtomValue(
    isHtmlRender && environmentId !== null
      ? htmlRenderDocumentAtom({
          environmentId,
          attachmentId: input.attachmentId,
          title: input.name,
        })
      : EMPTY_HTML_RENDER_DOCUMENT_ATOM,
  );
  const cachedHtml = isHtmlRender && htmlDoc._tag === "Cached" ? htmlDoc.html : null;
  const refresh = useRefreshAssetUrl(environmentId, resource);
  const [rendered, setRendered] = useState(true);
  const [revision, setRevision] = useState(0);
  const [sharing, setSharing] = useState(false);
  const attachment = input.attachment;
  const localPreviewAtom = localAttachmentPreviewAtom(attachment);
  const localPreview = localAttachmentPreviewState(useAtomValue(localPreviewAtom));
  const refreshLocalPreview = useAtomRefresh(localPreviewAtom);
  const skipRemoteUrl =
    attachment !== null ||
    (isHtmlRender && (htmlDoc._tag === "Loading" || htmlDoc._tag === "Cached"));
  const remote = useFreshAssetUrl(environmentId, skipRemoteUrl ? null : resource, revision);
  const remoteUrl = AsyncResult.isSuccess(remote) && !remote.waiting ? remote.value : null;
  const uri = attachment ? localPreview.uri : (remoteUrl?.url ?? null);
  const needsText =
    kind === "text" || kind === "markdown" || (kind === "html" && !rendered && cachedHtml === null);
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
  const cachedTextContent = (() => {
    if (cachedHtml === null || kind !== "html" || rendered) return null;
    const bytes = new TextEncoder().encode(cachedHtml);
    if (bytes.byteLength <= FILE_TEXT_PREVIEW_MAX_BYTES) {
      return { text: cachedHtml, truncated: false };
    }
    return {
      text: new TextDecoder().decode(bytes.subarray(0, FILE_TEXT_PREVIEW_MAX_BYTES)),
      truncated: true,
    };
  })();
  const content = cachedTextContent ?? (AsyncResult.isSuccess(text) ? text.value : null);
  const contentError = AsyncResult.isFailure(text)
    ? (errorDisplayMessage(Option.getOrNull(AsyncResult.error(text)), resolve) ??
      resolve(msg("Could not read this file.")))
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
    : cachedHtml !== null
      ? null
      : AsyncResult.isFailure(remote)
        ? (errorDisplayMessage(Option.getOrNull(AsyncResult.error(remote)), resolve) ??
          resolve(msg("The attachment is unavailable.")))
        : null;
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
    kind,
    ...presentation,
    uri,
    cachedHtml,
    /** Native viewers resolve their own fresh URL from this instead of reusing `uri`. */
    resource,
    content,
    table,
    error: error ?? contentError,
    needsText,
    rendered,
    setRendered,
    revision,
    retry: () => {
      setRevision((value) => value + 1);
      if (attachment) refreshLocalPreview();
    },
    share,
    sharing,
  };
}
